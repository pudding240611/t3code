use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;

pub const ORCHESTRATION_PROTOCOL_VERSION: u32 = 2;
pub const ORCHESTRATION_PROTOCOL_QUERY_PARAM: &str = "orchestrationProtocol";
pub const ORCHESTRATION_PROTOCOL_HEADER: &str = "x-t3-orchestration-protocol";
pub const CLIENT_ANALYTICS_QUERY_PARAM: &str = "clientAnalytics";
pub const CLIENT_CAPABILITIES_QUERY_PARAM: &str = "clientCapabilities";
pub const SOCKET_FRAME_PARTS_QUERY_PARAM: &str = "frameParts";

pub const DEFAULT_CLIENT_CAPABILITIES: &str = "settingsSecretReferences,httpUsageLimitSources";

pub mod methods {
    pub const SUBSCRIBE_SERVER_CONFIG: &str = "subscribeServerConfig";
    pub const SERVER_PROBE: &str = "server.probe";
    pub const SERVER_GET_CONFIG: &str = "server.getConfig";
    pub const SUBSCRIBE_SHELL: &str = "orchestration.subscribeShell";
    pub const SUBSCRIBE_THREAD: &str = "orchestration.subscribeThread";
    pub const DISPATCH_COMMAND: &str = "orchestration.dispatchCommand";
    pub const LAUNCH_THREAD: &str = "orchestration.launchThread";
    pub const GET_TURN_ITEM: &str = "orchestration.getTurnItem";
    pub const GET_THREAD_FAMILY: &str = "orchestration.getThreadFamily";
    pub const SEARCH_THREADS: &str = "orchestration.searchThreads";
    pub const GET_TURN_DIFF: &str = "orchestration.getTurnDiff";
    pub const GET_FULL_THREAD_DIFF: &str = "orchestration.getFullThreadDiff";
    pub const REMOTE_WORKSPACE_GET_STATUS: &str = "remoteWorkspace.getStatus";
    pub const REMOTE_WORKSPACE_HUB_STATUS: &str = "remoteWorkspace.hubStatus";
    pub const OPTIMIZATION_PROPOSALS_LIST: &str = "optimizationProposals.list";
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EnvironmentPlatform {
    #[serde(default)]
    pub os: String,
    #[serde(default)]
    pub arch: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub machine: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EnvironmentCapabilities {
    #[serde(default)]
    pub repository_identity: bool,
    #[serde(default)]
    pub access_token_renewal: Option<bool>,
    #[serde(default)]
    pub connection_probe: Option<bool>,
    #[serde(default)]
    pub attachment_uploads: Option<bool>,
    #[serde(default)]
    pub thread_settlement: Option<bool>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EnvironmentDescriptor {
    pub environment_id: String,
    pub label: String,
    pub platform: EnvironmentPlatform,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub time_zone: Option<String>,
    pub server_version: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub orchestration_protocol_version: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub database_migration: Option<u32>,
    #[serde(default)]
    pub capabilities: EnvironmentCapabilities,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerProbeResult {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub server_time: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub environment_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub server_version: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerConfigSummary {
    pub environment: EnvironmentDescriptor,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub server_time: Option<String>,
}

#[derive(Debug, Clone)]
pub enum ServerConfigStreamEvent {
    Snapshot {
        config: ServerConfigSummary,
        raw: Box<RawValue>,
    },
    ProviderStatuses {
        raw: Box<RawValue>,
    },
    ProviderStatusDeltas {
        raw: Box<RawValue>,
    },
    UsageLimitSourcesUpdated {
        raw: Box<RawValue>,
    },
    KeybindingsUpdated {
        raw: Box<RawValue>,
    },
    SettingsUpdated {
        raw: Box<RawValue>,
    },
    EnvironmentThemesUpdated {
        raw: Box<RawValue>,
    },
    Unknown {
        event_type: String,
        raw: Box<RawValue>,
    },
}

impl ServerConfigStreamEvent {
    pub fn from_raw(raw: Box<RawValue>) -> Result<Self, serde_json::Error> {
        #[derive(Deserialize)]
        struct Envelope {
            #[serde(rename = "type")]
            event_type: String,
            #[serde(default)]
            config: Option<Box<RawValue>>,
        }
        let env: Envelope = serde_json::from_str(raw.get())?;
        Ok(match env.event_type.as_str() {
            "snapshot" => {
                let cfg_raw = env.config.ok_or_else(|| {
                    serde::de::Error::missing_field("config")
                })?;
                let config: ServerConfigSummary = serde_json::from_str(cfg_raw.get())?;
                Self::Snapshot { config, raw }
            }
            "providerStatuses" => Self::ProviderStatuses { raw },
            "providerStatusDeltas" => Self::ProviderStatusDeltas { raw },
            "usageLimitSourcesUpdated" => Self::UsageLimitSourcesUpdated { raw },
            "keybindingsUpdated" => Self::KeybindingsUpdated { raw },
            "settingsUpdated" => Self::SettingsUpdated { raw },
            "environmentThemesUpdated" => Self::EnvironmentThemesUpdated { raw },
            other => Self::Unknown {
                event_type: other.to_string(),
                raw,
            },
        })
    }
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectShell {
    pub id: String,
    pub title: String,
    #[serde(default)]
    pub workspace_root: Option<String>,
    #[serde(default)]
    pub default_model_selection: Option<serde_json::Value>,
    #[serde(default)]
    pub pinned_at: Option<String>,
    #[serde(default)]
    pub archived_at: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ThreadShell {
    pub id: String,
    pub project_id: String,
    pub title: String,
    #[serde(default)]
    pub updated_at: Option<String>,
    #[serde(default)]
    pub created_at: Option<String>,
    #[serde(default)]
    pub archived_at: Option<String>,
    #[serde(default)]
    pub settled_at: Option<String>,
    #[serde(default)]
    pub pinned_at: Option<String>,
    #[serde(default)]
    pub snoozed_until: Option<String>,
    #[serde(default)]
    pub active_run_status: Option<String>,
    #[serde(default)]
    pub has_pending_user_input: Option<bool>,
    #[serde(default)]
    pub unread: Option<bool>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShellSnapshot {
    #[serde(default)]
    pub schema_version: Option<u32>,
    pub snapshot_sequence: u64,
    #[serde(default)]
    pub projects: Vec<ProjectShell>,
    #[serde(default)]
    pub threads: Vec<ThreadShell>,
}

#[derive(Debug, Clone)]
pub enum ShellStreamItem {
    Synchronized,
    SnapshotRequired,
    Snapshot {
        snapshot: ShellSnapshot,
    },
    ProjectUpdated {
        sequence: u64,
        project: ProjectShell,
    },
    ProjectRemoved {
        sequence: u64,
        project_id: String,
    },
    ThreadUpdated {
        sequence: u64,
        location: String,
        thread: ThreadShell,
    },
    ThreadRemoved {
        sequence: u64,
        location: String,
        thread_id: String,
    },
    Unknown {
        kind: String,
        raw: Box<RawValue>,
    },
}

impl ShellStreamItem {
    pub fn from_raw(raw: Box<RawValue>) -> Result<Self, serde_json::Error> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Peek {
            kind: String,
            #[serde(default)]
            sequence: Option<u64>,
            #[serde(default)]
            location: Option<String>,
            #[serde(default)]
            project_id: Option<String>,
            #[serde(default)]
            thread_id: Option<String>,
            #[serde(default)]
            snapshot: Option<ShellSnapshot>,
            #[serde(default)]
            project: Option<ProjectShell>,
            #[serde(default)]
            thread: Option<ThreadShell>,
        }
        let p: Peek = serde_json::from_str(raw.get())?;
        Ok(match p.kind.as_str() {
            "synchronized" => Self::Synchronized,
            "snapshot-required" => Self::SnapshotRequired,
            "snapshot" => Self::Snapshot {
                snapshot: p
                    .snapshot
                    .ok_or_else(|| serde::de::Error::missing_field("snapshot"))?,
            },
            "project.updated" => Self::ProjectUpdated {
                sequence: p
                    .sequence
                    .ok_or_else(|| serde::de::Error::missing_field("sequence"))?,
                project: p
                    .project
                    .ok_or_else(|| serde::de::Error::missing_field("project"))?,
            },
            "project.removed" => Self::ProjectRemoved {
                sequence: p
                    .sequence
                    .ok_or_else(|| serde::de::Error::missing_field("sequence"))?,
                project_id: p
                    .project_id
                    .ok_or_else(|| serde::de::Error::missing_field("projectId"))?,
            },
            "thread.updated" => Self::ThreadUpdated {
                sequence: p
                    .sequence
                    .ok_or_else(|| serde::de::Error::missing_field("sequence"))?,
                location: p.location.unwrap_or_else(|| "active".to_string()),
                thread: p
                    .thread
                    .ok_or_else(|| serde::de::Error::missing_field("thread"))?,
            },
            "thread.removed" => Self::ThreadRemoved {
                sequence: p
                    .sequence
                    .ok_or_else(|| serde::de::Error::missing_field("sequence"))?,
                location: p.location.unwrap_or_else(|| "active".to_string()),
                thread_id: p
                    .thread_id
                    .ok_or_else(|| serde::de::Error::missing_field("threadId"))?,
            },
            other => Self::Unknown {
                kind: other.to_string(),
                raw,
            },
        })
    }
}

#[derive(Debug, Clone)]
pub enum ThreadStreamItem {
    Synchronized,
    Snapshot {
        snapshot_sequence: u64,
        projection: Box<RawValue>,
    },
    Event {
        sequence: u64,
        event_type: String,
        event: Box<RawValue>,
    },
    UnknownEvent {
        sequence: u64,
        event_type: String,
    },
    Unknown {
        kind: String,
        raw: Box<RawValue>,
    },
}

impl ThreadStreamItem {
    pub fn from_raw(raw: Box<RawValue>) -> Result<Self, serde_json::Error> {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Peek {
            kind: String,
            #[serde(default)]
            snapshot_sequence: Option<u64>,
            #[serde(default)]
            sequence: Option<u64>,
            #[serde(default)]
            projection: Option<Box<RawValue>>,
            #[serde(default)]
            event: Option<Box<RawValue>>,
            #[serde(default)]
            event_type: Option<String>,
        }
        #[derive(Deserialize)]
        struct EventTypePeek {
            #[serde(rename = "type")]
            event_type: String,
        }
        let p: Peek = serde_json::from_str(raw.get())?;
        Ok(match p.kind.as_str() {
            "synchronized" => Self::Synchronized,
            "snapshot" => Self::Snapshot {
                snapshot_sequence: p
                    .snapshot_sequence
                    .ok_or_else(|| serde::de::Error::missing_field("snapshotSequence"))?,
                projection: p
                    .projection
                    .ok_or_else(|| serde::de::Error::missing_field("projection"))?,
            },
            "event" => {
                let event = p
                    .event
                    .ok_or_else(|| serde::de::Error::missing_field("event"))?;
                let et: EventTypePeek = serde_json::from_str(event.get())?;
                Self::Event {
                    sequence: p
                        .sequence
                        .ok_or_else(|| serde::de::Error::missing_field("sequence"))?,
                    event_type: et.event_type,
                    event,
                }
            }
            "unknown-event" => Self::UnknownEvent {
                sequence: p
                    .sequence
                    .ok_or_else(|| serde::de::Error::missing_field("sequence"))?,
                event_type: p.event_type.unwrap_or_else(|| "unknown".to_string()),
            },
            other => Self::Unknown {
                kind: other.to_string(),
                raw,
            },
        })
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SubscribeShellInput {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub after_sequence: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub request_completion_marker: Option<bool>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SubscribeThreadInput {
    pub thread_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub after_sequence: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub request_completion_marker: Option<bool>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SubscribeServerConfigInput {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub usage_limit_sources: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub usage_limits_command: Option<bool>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DispatchMessageCommand {
    #[serde(rename = "type")]
    pub command_type: &'static str,
    pub command_id: String,
    pub thread_id: String,
    pub message_id: String,
    pub text: String,
    pub attachments: Vec<serde_json::Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub created_by: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub creation_source: Option<&'static str>,
}

impl DispatchMessageCommand {
    pub fn new(thread_id: impl Into<String>, text: impl Into<String>) -> Self {
        Self {
            command_type: "message.dispatch",
            command_id: format!("cmd:{}", uuid::Uuid::new_v4()),
            thread_id: thread_id.into(),
            message_id: format!("msg:{}", uuid::Uuid::new_v4()),
            text: text.into(),
            attachments: Vec::new(),
            created_by: Some("user"),
            creation_source: Some("desktop"),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn skips_none_fields_on_subscribe_inputs() {
        let input = SubscribeShellInput {
            after_sequence: None,
            request_completion_marker: Some(true),
        };
        let json = serde_json::to_string(&input).unwrap();
        assert!(!json.contains("afterSequence"));
        assert!(json.contains("\"requestCompletionMarker\":true"));
    }

    #[test]
    fn decodes_unknown_shell_item_without_error() {
        let raw = RawValue::from_string(r#"{"kind":"future.event","foo":123}"#.to_string()).unwrap();
        let item = ShellStreamItem::from_raw(raw).unwrap();
        assert!(matches!(item, ShellStreamItem::Unknown { kind, .. } if kind == "future.event"));
    }
}
