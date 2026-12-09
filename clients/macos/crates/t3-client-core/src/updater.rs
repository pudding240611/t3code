use std::path::Path;
use std::time::Duration;

use futures_util::StreamExt;
use reqwest::redirect::Policy;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use tokio::io::AsyncWriteExt;
use url::Url;

use crate::CoreError;

pub const DEFAULT_UPDATE_REPO: &str = "pudding240611/t3code";
pub const RELEASE_TAG_PREFIX: &str = "macos-native-v";
const MAX_DOWNLOAD_BYTES: u64 = 256 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq, uniffi::Record)]
pub struct FfiAppUpdateInfo {
    pub version: String,
    pub tag_name: String,
    pub notes: String,
    pub download_url: String,
    pub sha256_hex: String,
    pub size_bytes: u64,
    pub html_url: String,
}

#[derive(Debug, Deserialize)]
struct GhRelease {
    tag_name: String,
    #[serde(default)]
    draft: bool,
    #[serde(default)]
    body: Option<String>,
    html_url: String,
    #[serde(default)]
    assets: Vec<GhAsset>,
}

#[derive(Debug, Deserialize)]
struct GhAsset {
    name: String,
    browser_download_url: String,
    #[serde(default)]
    size: u64,
}

/// Compares version strings like `0.1.0-alpha.1` < `0.1.0-alpha.2` < `0.1.0-beta.1` < `0.1.0` < `0.1.1`.
pub fn is_newer_version(current: &str, candidate: &str) -> bool {
    parse_version_key(candidate) > parse_version_key(current)
}

#[derive(Debug, PartialEq, Eq, PartialOrd, Ord)]
struct VersionKey {
    major: u64,
    minor: u64,
    patch: u64,
    /// `true` for stable releases (no pre-release suffix), `false` for pre-releases.
    is_stable: bool,
    pre_label: String,
    pre_num: u64,
}

fn parse_version_key(raw: &str) -> VersionKey {
    let trimmed = raw.trim().trim_start_matches('v');
    let (core, pre) = match trimmed.split_once('-') {
        Some((c, p)) => (c, Some(p)),
        None => (trimmed, None),
    };
    let mut nums = core.split('.').map(|s| s.parse::<u64>().unwrap_or(0));
    let major = nums.next().unwrap_or(0);
    let minor = nums.next().unwrap_or(0);
    let patch = nums.next().unwrap_or(0);

    match pre {
        None => VersionKey {
            major,
            minor,
            patch,
            is_stable: true,
            pre_label: String::new(),
            pre_num: 0,
        },
        Some(p) => {
            let (label, num) = match p.rsplit_once('.') {
                Some((l, n)) if n.chars().all(|c| c.is_ascii_digit()) => {
                    (l.to_ascii_lowercase(), n.parse::<u64>().unwrap_or(0))
                }
                _ => (p.to_ascii_lowercase(), 0),
            };
            VersionKey {
                major,
                minor,
                patch,
                is_stable: false,
                pre_label: label,
                pre_num: num,
            }
        }
    }
}

pub fn parse_sha256_for_asset(sums_text: &str, asset_name: &str) -> Option<String> {
    for line in sums_text.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let mut parts = trimmed.split_whitespace();
        let Some(hash) = parts.next() else { continue };
        let Some(file) = parts.next() else { continue };
        let normalized_file = file
            .trim_start_matches('*')
            .rsplit('/')
            .next()
            .unwrap_or(file);
        if normalized_file == asset_name
            && hash.len() == 64
            && hash.chars().all(|c| c.is_ascii_hexdigit())
        {
            return Some(hash.to_ascii_lowercase());
        }
    }
    None
}

fn is_trusted_github_url(url_str: &str) -> bool {
    let Ok(url) = Url::parse(url_str) else {
        return false;
    };
    if url.scheme() != "https" {
        return false;
    }
    let Some(host) = url.host_str() else {
        return false;
    };
    host == "github.com"
        || host == "api.github.com"
        || host == "objects.githubusercontent.com"
        || host.ends_with(".githubusercontent.com")
}

fn build_http_client(timeout_secs: u64) -> Result<reqwest::Client, CoreError> {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(timeout_secs))
        .redirect(Policy::limited(5))
        .user_agent("zxczCode-macOS-Updater/1.0")
        .build()
        .map_err(|e| CoreError::Internal {
            message: format!("failed to build update HTTP client: {e}"),
        })
}

pub async fn check_for_update(
    repo: &str,
    current_version: &str,
) -> Result<Option<FfiAppUpdateInfo>, CoreError> {
    let client = build_http_client(20)?;
    let url = format!("https://api.github.com/repos/{repo}/releases?per_page=20");
    let resp = client
        .get(&url)
        .header("Accept", "application/vnd.github+json")
        .send()
        .await
        .map_err(|e| CoreError::Sync {
            message: format!("update check failed: {e}"),
        })?;

    if !resp.status().is_success() {
        return Err(CoreError::Sync {
            message: format!("GitHub releases returned HTTP {}", resp.status().as_u16()),
        });
    }

    let releases: Vec<GhRelease> = resp.json().await.map_err(|e| CoreError::Sync {
        message: format!("failed to parse GitHub releases: {e}"),
    })?;

    let mut best: Option<(String, &GhRelease, &GhAsset, &GhAsset)> = None;
    for rel in &releases {
        if rel.draft {
            continue;
        }
        let Some(ver) = rel.tag_name.strip_prefix(RELEASE_TAG_PREFIX) else {
            continue;
        };
        if !is_newer_version(current_version, ver) {
            continue;
        }
        let zip_name = format!("zxczCode-{ver}-arm64.zip");
        let Some(zip_asset) = rel.assets.iter().find(|a| a.name == zip_name) else {
            continue;
        };
        let Some(sums_asset) = rel.assets.iter().find(|a| a.name == "SHA256SUMS.txt") else {
            continue;
        };
        if !is_trusted_github_url(&zip_asset.browser_download_url)
            || !is_trusted_github_url(&sums_asset.browser_download_url)
        {
            continue;
        }
        let replace = match &best {
            None => true,
            Some((best_ver, _, _, _)) => is_newer_version(best_ver, ver),
        };
        if replace {
            best = Some((ver.to_string(), rel, zip_asset, sums_asset));
        }
    }

    let Some((version, rel, zip_asset, sums_asset)) = best else {
        return Ok(None);
    };

    let sums_resp = client
        .get(&sums_asset.browser_download_url)
        .send()
        .await
        .map_err(|e| CoreError::Sync {
            message: format!("failed to fetch SHA256SUMS.txt: {e}"),
        })?;
    if !sums_resp.status().is_success() {
        return Err(CoreError::Sync {
            message: format!(
                "SHA256SUMS.txt returned HTTP {}",
                sums_resp.status().as_u16()
            ),
        });
    }
    let sums_text = sums_resp.text().await.map_err(|e| CoreError::Sync {
        message: format!("failed to read SHA256SUMS.txt: {e}"),
    })?;
    let sha256_hex =
        parse_sha256_for_asset(&sums_text, &zip_asset.name).ok_or_else(|| CoreError::Sync {
            message: format!("SHA256SUMS.txt missing checksum for {}", zip_asset.name),
        })?;

    Ok(Some(FfiAppUpdateInfo {
        version,
        tag_name: rel.tag_name.clone(),
        notes: rel.body.clone().unwrap_or_default(),
        download_url: zip_asset.browser_download_url.clone(),
        sha256_hex,
        size_bytes: zip_asset.size,
        html_url: rel.html_url.clone(),
    }))
}

pub async fn download_and_verify_update(
    download_url: &str,
    expected_sha256_hex: &str,
    dest_zip_path: &str,
) -> Result<String, CoreError> {
    if !is_trusted_github_url(download_url) {
        return Err(CoreError::InvalidArgument {
            message: "update download URL must be a trusted GitHub HTTPS URL".to_string(),
        });
    }
    let expected = expected_sha256_hex.trim().to_ascii_lowercase();
    if expected.len() != 64 || !expected.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err(CoreError::InvalidArgument {
            message: "expected_sha256 must be a 64-character hex digest".to_string(),
        });
    }

    let dest = Path::new(dest_zip_path);
    if let Some(parent) = dest.parent() {
        tokio::fs::create_dir_all(parent)
            .await
            .map_err(|e| CoreError::Internal {
                message: format!("failed to create download dir: {e}"),
            })?;
    }
    let part_path = format!("{dest_zip_path}.part");

    let client = build_http_client(180)?;
    let resp = client
        .get(download_url)
        .send()
        .await
        .map_err(|e| CoreError::Sync {
            message: format!("update download failed: {e}"),
        })?;
    if !resp.status().is_success() {
        return Err(CoreError::Sync {
            message: format!("update download returned HTTP {}", resp.status().as_u16()),
        });
    }

    let mut file = tokio::fs::File::create(&part_path)
        .await
        .map_err(|e| CoreError::Internal {
            message: format!("failed to create temp update file: {e}"),
        })?;
    let mut hasher = Sha256::new();
    let mut total: u64 = 0;
    let mut stream = resp.bytes_stream();

    while let Some(chunk_res) = stream.next().await {
        let chunk = match chunk_res {
            Ok(c) => c,
            Err(e) => {
                let _ = tokio::fs::remove_file(&part_path).await;
                return Err(CoreError::Sync {
                    message: format!("download interrupted: {e}"),
                });
            }
        };
        total = total.saturating_add(chunk.len() as u64);
        if total > MAX_DOWNLOAD_BYTES {
            let _ = tokio::fs::remove_file(&part_path).await;
            return Err(CoreError::Sync {
                message: "update archive exceeded 256 MiB safety limit".to_string(),
            });
        }
        hasher.update(&chunk);
        if let Err(e) = file.write_all(&chunk).await {
            let _ = tokio::fs::remove_file(&part_path).await;
            return Err(CoreError::Internal {
                message: format!("failed to write update file: {e}"),
            });
        }
    }

    file.flush().await.map_err(|e| CoreError::Internal {
        message: format!("failed to flush update file: {e}"),
    })?;
    drop(file);

    let actual_bytes = hasher.finalize();
    let actual_hex: String = actual_bytes.iter().map(|b| format!("{b:02x}")).collect();
    if actual_hex != expected {
        let _ = tokio::fs::remove_file(&part_path).await;
        return Err(CoreError::Sync {
            message: format!(
                "SHA-256 checksum mismatch (expected {expected}, got {actual_hex})"
            ),
        });
    }

    tokio::fs::rename(&part_path, dest)
        .await
        .map_err(|e| CoreError::Internal {
            message: format!("failed to finalize downloaded update: {e}"),
        })?;
    Ok(dest_zip_path.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compares_semver_and_prerelease_versions_correctly() {
        assert!(is_newer_version("0.1.0-alpha.1", "0.1.0-alpha.2"));
        assert!(is_newer_version("0.1.0-alpha.9", "0.1.0-alpha.10"));
        assert!(is_newer_version("0.1.0-alpha.2", "0.1.0-beta.1"));
        assert!(is_newer_version("0.1.0-beta.1", "0.1.0"));
        assert!(is_newer_version("0.1.0", "0.1.1"));
        assert!(!is_newer_version("0.1.0", "0.1.0-alpha.9"));
        assert!(!is_newer_version("0.1.0-alpha.2", "0.1.0-alpha.2"));
        assert!(!is_newer_version("0.2.0", "0.1.9"));
    }

    #[test]
    fn parses_sha256sums_and_validates_trusted_urls() {
        let sums = "\
0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef  zxczCode-0.1.0-alpha.2-arm64.dmg
fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210 *dist/zxczCode-0.1.0-alpha.2-arm64.zip
";
        assert_eq!(
            parse_sha256_for_asset(sums, "zxczCode-0.1.0-alpha.2-arm64.zip"),
            Some("fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210".to_string())
        );
        assert_eq!(parse_sha256_for_asset(sums, "missing.zip"), None);

        assert!(is_trusted_github_url(
            "https://github.com/pudding240611/t3code/releases/download/macos-native-v0.1.0/a.zip"
        ));
        assert!(is_trusted_github_url(
            "https://objects.githubusercontent.com/github-production-release-asset/foo"
        ));
        assert!(!is_trusted_github_url("http://github.com/a/b"));
        assert!(!is_trusted_github_url("https://evil.example.com/a.zip"));
    }
}
