use std::fs;
use std::io::Write;
use std::path::PathBuf;

use clap::{Parser, Subcommand};
use serde::{Deserialize, Serialize};
use t3_auth::{AuthClient, CloudflareAccessToken, DpopSigner, P256DpopSigner};
use t3_proto::{ConnectConfig, RpcConnection};
use t3_wire::methods;
use t3_wire::{
    DispatchMessageCommand, ServerConfigStreamEvent, ServerProbeResult, ShellStreamItem,
    SubscribeServerConfigInput, SubscribeShellInput, SubscribeThreadInput, ThreadStreamItem,
};
use tokio::sync::mpsc;

#[derive(Parser)]
#[command(name = "t3c", about = "zxcz Code native Rust protocol CLI (Phase 0 spike)")]
struct Cli {
    /// Path to local CLI credential/session file (0600). Never pass ~/.t3/userdata!
    #[arg(long, env = "T3C_STATE_FILE", default_value = "/tmp/t3c-session.json")]
    state_file: PathBuf,

    #[command(subcommand)]
    command: Commands,
}

#[derive(Subcommand)]
enum Commands {
    /// Fetch /.well-known/t3/environment and validate orchestration protocol v2.
    Inspect {
        #[arg(long)]
        url: String,
        #[arg(long, env = "CF_ACCESS_CLIENT_ID")]
        cf_client_id: Option<String>,
        #[arg(long, env = "CF_ACCESS_CLIENT_SECRET")]
        cf_client_secret: Option<String>,
    },
    /// Exchange a pairing token at /oauth/token (DPoP ES256 by default) and persist session state.
    Pair {
        #[arg(long)]
        url: String,
        #[arg(long)]
        pairing_token: String,
        #[arg(long, default_value = "zxcz-mac-t3c")]
        label: String,
        /// Use non-renewable 30-day Bearer token instead of renewable DPoP.
        #[arg(long)]
        bearer: bool,
        #[arg(long, env = "CF_ACCESS_CLIENT_ID")]
        cf_client_id: Option<String>,
        #[arg(long, env = "CF_ACCESS_CLIENT_SECRET")]
        cf_client_secret: Option<String>,
    },
    /// Renew the saved DPoP access token in place at /oauth/token.
    Renew,
    /// Open /ws, verify serverConfig snapshot + environmentId, and run server.probe.
    Probe,
    /// Subscribe to orchestration.subscribeShell and print projects/threads.
    Shell {
        #[arg(long)]
        follow: bool,
        #[arg(long)]
        after_sequence: Option<u64>,
        #[arg(long)]
        record: Option<PathBuf>,
    },
    /// Subscribe to orchestration.subscribeThread for a specific thread ID.
    Thread {
        thread_id: String,
        #[arg(long)]
        follow: bool,
        #[arg(long)]
        after_sequence: Option<u64>,
        #[arg(long)]
        record: Option<PathBuf>,
    },
    /// Dispatch a message.dispatch command to a thread.
    Send {
        thread_id: String,
        text: String,
    },
}

#[derive(Debug, Serialize, Deserialize)]
struct SavedSession {
    url: String,
    environment_id: String,
    access_token: String,
    token_type: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    dpop_private_key_pem: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    cf_access: Option<CloudflareAccessToken>,
}

fn build_cf_access(
    url: &str,
    id: Option<String>,
    secret: Option<String>,
) -> Result<Option<CloudflareAccessToken>, Box<dyn std::error::Error>> {
    match (id, secret) {
        (Some(id), Some(secret)) => Ok(Some(CloudflareAccessToken::new(url, id, secret)?)),
        (None, None) => Ok(None),
        _ => Err("both --cf-client-id and --cf-client-secret must be provided together".into()),
    }
}

fn save_session(path: &PathBuf, session: &SavedSession) -> Result<(), Box<dyn std::error::Error>> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let bytes = serde_json::to_vec_pretty(session)?;
    fs::write(path, bytes)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o600))?;
    }
    Ok(())
}

fn load_session(path: &PathBuf) -> Result<SavedSession, Box<dyn std::error::Error>> {
    let raw = fs::read_to_string(path)?;
    Ok(serde_json::from_str(&raw)?)
}

async fn connect_ready(
    session: &SavedSession,
    record_path: Option<PathBuf>,
) -> Result<(RpcConnection, Option<tokio::task::JoinHandle<()>>), Box<dyn std::error::Error>> {
    let auth = AuthClient::new(&session.url, session.cf_access.clone())?;
    let signer = match &session.dpop_private_key_pem {
        Some(pem) => Some(P256DpopSigner::from_pkcs8_pem(pem)?),
        None => None,
    };
    let signer_ref: Option<&dyn DpopSigner> = signer.as_ref().map(|s| s as &dyn DpopSigner);
    let ws_url = auth
        .resolve_ws_url(&session.access_token, signer_ref)
        .await?;
    let gateway_headers = auth.ws_gateway_headers(&ws_url);

    let (tap_tx, tap_handle) = if let Some(path) = record_path {
        let (tx, mut rx) = mpsc::unbounded_channel::<String>();
        let handle = tokio::spawn(async move {
            if let Ok(mut file) = fs::File::create(&path) {
                while let Some(frame) = rx.recv().await {
                    let _ = writeln!(file, "{frame}");
                }
            }
        });
        (Some(tx), Some(handle))
    } else {
        (None, None)
    };

    let mut cfg = ConnectConfig::new(ws_url.to_string());
    cfg.extra_headers = gateway_headers;
    cfg.raw_frame_tap = tap_tx;

    let conn = RpcConnection::connect(cfg).await?;

    // Mirror client-runtime readiness gate: subscribeServerConfig first, verify environmentId.
    let mut cfg_stream = conn
        .subscribe_raw(
            methods::SUBSCRIBE_SERVER_CONFIG,
            serde_json::to_value(SubscribeServerConfigInput {
                usage_limit_sources: Some(true),
                usage_limits_command: Some(true),
            })?,
        )
        .await?;

    loop {
        let Some(item) = cfg_stream.next().await else {
            return Err("subscribeServerConfig closed before snapshot".into());
        };
        let ev = ServerConfigStreamEvent::from_raw(item?)?;
        if let ServerConfigStreamEvent::Snapshot { config, .. } = ev {
            if config.environment.environment_id != session.environment_id {
                return Err(format!(
                    "environmentId mismatch: expected {}, got {}",
                    session.environment_id, config.environment.environment_id
                )
                .into());
            }
            tracing::info!(
                env_id = %config.environment.environment_id,
                version = %config.environment.server_version,
                "session ready"
            );
            break;
        }
    }
    cfg_stream.interrupt().await;
    Ok((conn, tap_handle))
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info")),
        )
        .with_writer(std::io::stderr)
        .init();

    let cli = Cli::parse();
    match cli.command {
        Commands::Inspect {
            url,
            cf_client_id,
            cf_client_secret,
        } => {
            let cf = build_cf_access(&url, cf_client_id, cf_client_secret)?;
            let auth = AuthClient::new(&url, cf)?;
            let desc = auth.fetch_descriptor().await?;
            println!("{}", serde_json::to_string_pretty(&desc)?);
        }
        Commands::Pair {
            url,
            pairing_token,
            label,
            bearer,
            cf_client_id,
            cf_client_secret,
        } => {
            let cf = build_cf_access(&url, cf_client_id, cf_client_secret)?;
            let auth = AuthClient::new(&url, cf.clone())?;
            let desc = auth.fetch_descriptor().await?;
            let use_dpop = !bearer && desc.capabilities.access_token_renewal.unwrap_or(true);
            let signer = if use_dpop {
                Some(P256DpopSigner::generate())
            } else {
                None
            };
            let signer_ref: Option<&dyn DpopSigner> = signer.as_ref().map(|s| s as &dyn DpopSigner);
            let tok = auth
                .exchange_pairing_token(&pairing_token, &label, signer_ref)
                .await?;
            let saved = SavedSession {
                url,
                environment_id: desc.environment_id.clone(),
                access_token: tok.access_token,
                token_type: tok.token_type.clone(),
                dpop_private_key_pem: signer.as_ref().map(|s| s.to_pkcs8_pem()).transpose()?,
                cf_access: cf,
            };
            save_session(&cli.state_file, &saved)?;
            println!(
                "Paired {} ({}) via {} -> saved to {}",
                desc.label,
                desc.environment_id,
                tok.token_type,
                cli.state_file.display()
            );
        }
        Commands::Renew => {
            let mut session = load_session(&cli.state_file)?;
            let pem = session
                .dpop_private_key_pem
                .as_deref()
                .ok_or("saved session is Bearer-only (not DPoP renewable)")?;
            let signer = P256DpopSigner::from_pkcs8_pem(pem)?;
            let auth = AuthClient::new(&session.url, session.cf_access.clone())?;
            let renewed = auth
                .renew_dpop_token(&session.access_token, &signer)
                .await?;
            session.access_token = renewed.access_token;
            session.token_type = renewed.token_type.clone();
            save_session(&cli.state_file, &session)?;
            println!(
                "Renewed {} token (expires_in={:?}s) -> updated {}",
                renewed.token_type,
                renewed.expires_in,
                cli.state_file.display()
            );
        }
        Commands::Probe => {
            let session = load_session(&cli.state_file)?;
            let (conn, _) = connect_ready(&session, None).await?;
            let probe: ServerProbeResult = conn
                .call(methods::SERVER_PROBE, serde_json::json!({}))
                .await?;
            println!("{}", serde_json::to_string_pretty(&probe)?);
        }
        Commands::Shell {
            follow,
            after_sequence,
            record,
        } => {
            let session = load_session(&cli.state_file)?;
            let (conn, _tap) = connect_ready(&session, record).await?;
            let mut stream = conn
                .subscribe_raw(
                    methods::SUBSCRIBE_SHELL,
                    serde_json::to_value(SubscribeShellInput {
                        after_sequence,
                        request_completion_marker: Some(true),
                    })?,
                )
                .await?;
            while let Some(raw) = stream.next().await {
                match ShellStreamItem::from_raw(raw?)? {
                    ShellStreamItem::Snapshot { snapshot, .. } => {
                        println!(
                            "snapshot seq={} projects={} threads={}",
                            snapshot.snapshot_sequence,
                            snapshot.projects.len(),
                            snapshot.threads.len()
                        );
                        for p in &snapshot.projects {
                            println!("  project {}  {}", p.id, p.title);
                        }
                        for t in snapshot.threads.iter().take(20) {
                            println!(
                                "  thread  {}  [{}]  {}",
                                t.id,
                                if t.status.is_empty() { "idle" } else { &t.status },
                                t.title
                            );
                        }
                    }
                    ShellStreamItem::Synchronized => {
                        println!("synchronized");
                        if !follow {
                            stream.interrupt().await;
                            break;
                        }
                    }
                    ShellStreamItem::SnapshotRequired => {
                        println!("snapshot-required (resubscribe without afterSequence)");
                        if !follow {
                            break;
                        }
                    }
                    ShellStreamItem::ProjectUpdated { sequence, project } => {
                        println!("seq={sequence} project.updated {} {}", project.id, project.title);
                    }
                    ShellStreamItem::ProjectRemoved {
                        sequence,
                        project_id,
                    } => {
                        println!("seq={sequence} project.removed {project_id}");
                    }
                    ShellStreamItem::ThreadUpdated {
                        sequence,
                        location,
                        thread,
                    } => {
                        println!(
                            "seq={sequence} thread.updated ({location}) {} [{}] {}",
                            thread.id,
                            if thread.status.is_empty() { "idle" } else { &thread.status },
                            thread.title
                        );
                    }
                    ShellStreamItem::ThreadRemoved {
                        sequence,
                        location,
                        thread_id,
                    } => {
                        println!("seq={sequence} thread.removed ({location}) {thread_id}");
                    }
                    ShellStreamItem::Unknown { kind, .. } => {
                        println!("unknown shell item: {kind}");
                    }
                }
            }
        }
        Commands::Thread {
            thread_id,
            follow,
            after_sequence,
            record,
        } => {
            let session = load_session(&cli.state_file)?;
            let (conn, _tap) = connect_ready(&session, record).await?;
            let mut stream = conn
                .subscribe_raw(
                    methods::SUBSCRIBE_THREAD,
                    serde_json::to_value(SubscribeThreadInput {
                        thread_id,
                        after_sequence,
                        request_completion_marker: Some(true),
                        accept_bounded_snapshot: Some(true),
                        accept_deferred_work: Some(true),
                        accept_compact_turn_items: Some(true),
                        accept_deduped_bodies: Some(true),
                    })?,
                )
                .await?;
            while let Some(raw) = stream.next().await {
                match ThreadStreamItem::from_raw(raw?)? {
                    ThreadStreamItem::Snapshot {
                        snapshot_sequence,
                        projection,
                        has_more_history,
                        ..
                    } => {
                        println!(
                            "snapshot seq={} bytes={} has_more_history={}",
                            snapshot_sequence,
                            projection.get().len(),
                            has_more_history
                        );
                    }
                    ThreadStreamItem::Synchronized => {
                        println!("synchronized");
                        if !follow {
                            stream.interrupt().await;
                            break;
                        }
                    }
                    ThreadStreamItem::Event {
                        sequence,
                        event_type,
                        ..
                    } => {
                        println!("seq={sequence} event {event_type}");
                    }
                    ThreadStreamItem::UnknownEvent {
                        sequence,
                        event_type,
                    } => {
                        println!("seq={sequence} unknown-event {event_type}");
                    }
                    ThreadStreamItem::Unknown { kind, .. } => {
                        println!("unknown thread item: {kind}");
                    }
                }
            }
        }
        Commands::Send { thread_id, text } => {
            let session = load_session(&cli.state_file)?;
            let (conn, _) = connect_ready(&session, None).await?;
            let cmd = DispatchMessageCommand::new(thread_id, text);
            let res = conn
                .call_raw(methods::DISPATCH_COMMAND, serde_json::to_value(&cmd)?)
                .await?;
            println!("{}", res.get());
        }
    }
    Ok(())
}
