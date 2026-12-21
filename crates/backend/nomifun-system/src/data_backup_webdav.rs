//! Minimal WebDAV client for data-backup archives.
//!
//! Only the verbs the backup feature needs: `PROPFIND` (list / test),
//! `MKCOL` (create the backup folder), `PUT` (upload), `GET` (download)
//! and `DELETE`. Authentication is HTTP Basic over the user-configured
//! URL; the password comes from the OS credential store (see
//! `data_backup_credentials`) and is never persisted by NomiFun itself.

use std::path::Path;

use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64;
use futures::StreamExt;
use nomifun_common::AppError;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WebDavConfig {
    /// Base URL of the backup folder, e.g. `https://dav.example.com/nomifun/`.
    pub url: String,
    pub username: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct WebDavEntry {
    pub name: String,
    pub bytes: Option<u64>,
    pub modified: Option<String>,
}

pub struct WebDavClient {
    http: reqwest::Client,
    base_url: String,
    authorization: String,
}

impl WebDavClient {
    pub fn new(config: &WebDavConfig, password: &str) -> Result<Self, AppError> {
        let url = config.url.trim();
        if !(url.starts_with("https://") || url.starts_with("http://")) {
            return Err(AppError::BadRequest(
                "WebDAV URL must start with https:// (or http:// for a trusted LAN server)".into(),
            ));
        }
        let base_url = if url.ends_with('/') {
            url.to_owned()
        } else {
            format!("{url}/")
        };
        let http = reqwest::Client::builder()
            .connect_timeout(std::time::Duration::from_secs(15))
            .build()
            .map_err(|e| AppError::Internal(format!("build WebDAV HTTP client: {e}")))?;
        Ok(Self {
            http,
            base_url,
            authorization: format!(
                "Basic {}",
                BASE64.encode(format!("{}:{}", config.username, password))
            ),
        })
    }

    fn file_url(&self, name: &str) -> Result<String, AppError> {
        validate_backup_name(name)?;
        Ok(format!("{}{}", self.base_url, percent_encode_segment(name)))
    }

    async fn send(
        &self,
        method: reqwest::Method,
        url: String,
    ) -> Result<reqwest::Response, AppError> {
        self.http
            .request(method, &url)
            .header(reqwest::header::AUTHORIZATION, &self.authorization)
            .send()
            .await
            .map_err(|e| AppError::BadRequest(format!("WebDAV request failed: {e}")))
    }

    /// Ensure the backup folder exists (best effort) and verify credentials
    /// with a Depth:0 PROPFIND.
    pub async fn test(&self) -> Result<(), AppError> {
        let _ = self
            .send(
                reqwest::Method::from_bytes(b"MKCOL").expect("MKCOL is a valid method"),
                self.base_url.clone(),
            )
            .await;
        let response = self
            .http
            .request(
                reqwest::Method::from_bytes(b"PROPFIND").expect("PROPFIND is a valid method"),
                &self.base_url,
            )
            .header(reqwest::header::AUTHORIZATION, &self.authorization)
            .header("Depth", "0")
            .send()
            .await
            .map_err(|e| AppError::BadRequest(format!("WebDAV connection failed: {e}")))?;
        ensure_success(response, "WebDAV connection test").await?;
        Ok(())
    }

    pub async fn list(&self) -> Result<Vec<WebDavEntry>, AppError> {
        let response = self
            .http
            .request(
                reqwest::Method::from_bytes(b"PROPFIND").expect("PROPFIND is a valid method"),
                &self.base_url,
            )
            .header(reqwest::header::AUTHORIZATION, &self.authorization)
            .header("Depth", "1")
            .header(reqwest::header::CONTENT_TYPE, "application/xml")
            .body(
                "<?xml version=\"1.0\" encoding=\"utf-8\"?>\
                 <propfind xmlns=\"DAV:\"><prop><getcontentlength/>\
                 <getlastmodified/><resourcetype/></prop></propfind>",
            )
            .send()
            .await
            .map_err(|e| AppError::BadRequest(format!("WebDAV list failed: {e}")))?;
        let response = ensure_success(response, "WebDAV list").await?;
        let body = response
            .text()
            .await
            .map_err(|e| AppError::BadRequest(format!("read WebDAV listing: {e}")))?;
        Ok(parse_propfind(&body))
    }

    pub async fn upload(&self, name: &str, source: &Path) -> Result<u64, AppError> {
        let url = self.file_url(name)?;
        let _ = self
            .send(
                reqwest::Method::from_bytes(b"MKCOL").expect("MKCOL is a valid method"),
                self.base_url.clone(),
            )
            .await;
        let bytes = tokio::fs::metadata(source)
            .await
            .map_err(|e| AppError::Internal(format!("stat backup archive: {e}")))?
            .len();
        let file = tokio::fs::File::open(source)
            .await
            .map_err(|e| AppError::Internal(format!("open backup archive: {e}")))?;
        let stream = futures::stream::unfold(file, |mut file| async move {
            use tokio::io::AsyncReadExt;
            let mut buffer = vec![0u8; 256 * 1024];
            match file.read(&mut buffer).await {
                Ok(0) => None,
                Ok(read) => {
                    buffer.truncate(read);
                    Some((Ok::<_, std::io::Error>(buffer), file))
                }
                Err(error) => Some((Err(error), file)),
            }
        });
        let response = self
            .http
            .put(&url)
            .header(reqwest::header::AUTHORIZATION, &self.authorization)
            .header(reqwest::header::CONTENT_LENGTH, bytes)
            .header(reqwest::header::CONTENT_TYPE, "application/octet-stream")
            .body(reqwest::Body::wrap_stream(stream))
            .send()
            .await
            .map_err(|e| AppError::BadRequest(format!("WebDAV upload failed: {e}")))?;
        ensure_success(response, "WebDAV upload").await?;
        Ok(bytes)
    }

    pub async fn download(&self, name: &str, destination: &Path) -> Result<u64, AppError> {
        let url = self.file_url(name)?;
        let response = self
            .http
            .get(&url)
            .header(reqwest::header::AUTHORIZATION, &self.authorization)
            .send()
            .await
            .map_err(|e| AppError::BadRequest(format!("WebDAV download failed: {e}")))?;
        let response = ensure_success(response, "WebDAV download").await?;
        let mut file = tokio::fs::File::create(destination)
            .await
            .map_err(|e| AppError::Internal(format!("create download file: {e}")))?;
        let mut stream = response.bytes_stream();
        let mut total: u64 = 0;
        while let Some(chunk) = stream.next().await {
            let chunk =
                chunk.map_err(|e| AppError::BadRequest(format!("WebDAV download failed: {e}")))?;
            total += chunk.len() as u64;
            tokio::io::AsyncWriteExt::write_all(&mut file, &chunk)
                .await
                .map_err(|e| AppError::Internal(format!("write download file: {e}")))?;
        }
        tokio::io::AsyncWriteExt::flush(&mut file)
            .await
            .map_err(|e| AppError::Internal(format!("flush download file: {e}")))?;
        Ok(total)
    }

    pub async fn delete(&self, name: &str) -> Result<(), AppError> {
        let url = self.file_url(name)?;
        let response = self.send(reqwest::Method::DELETE, url).await?;
        ensure_success(response, "WebDAV delete").await?;
        Ok(())
    }
}

async fn ensure_success(
    response: reqwest::Response,
    action: &str,
) -> Result<reqwest::Response, AppError> {
    let status = response.status();
    if status.is_success() || status.as_u16() == 207 {
        return Ok(response);
    }
    let hint = match status.as_u16() {
        401 | 403 => " (check the WebDAV username/password)",
        404 => " (folder or file not found on the server)",
        507 => " (server storage is full)",
        _ => "",
    };
    Err(AppError::BadRequest(format!(
        "{action} failed: HTTP {status}{hint}"
    )))
}

/// Backup file names are generated by NomiFun; refuse anything that could
/// escape the configured WebDAV folder or a local backup directory.
pub fn validate_backup_name(name: &str) -> Result<(), AppError> {
    if name.is_empty()
        || name.contains('/')
        || name.contains('\\')
        || name.contains("..")
        || !name.ends_with(&format!(".{}", nomifun_common::data_backup::BACKUP_FILE_EXTENSION))
    {
        return Err(AppError::BadRequest(format!(
            "invalid backup file name: {name}"
        )));
    }
    Ok(())
}

fn percent_encode_segment(segment: &str) -> String {
    let mut encoded = String::with_capacity(segment.len());
    for byte in segment.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                encoded.push(byte as char)
            }
            _ => encoded.push_str(&format!("%{byte:02X}")),
        }
    }
    encoded
}

fn percent_decode(value: &str) -> String {
    let bytes = value.as_bytes();
    let mut decoded = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%'
            && index + 2 < bytes.len()
            && let Ok(byte) = u8::from_str_radix(&value[index + 1..index + 3], 16)
        {
            decoded.push(byte);
            index += 3;
        } else {
            decoded.push(bytes[index]);
            index += 1;
        }
    }
    String::from_utf8_lossy(&decoded).into_owned()
}

/// Tolerant PROPFIND parser: namespace prefixes vary by server, so match on
/// local element names instead of requiring a full XML parser dependency.
fn parse_propfind(body: &str) -> Vec<WebDavEntry> {
    let mut entries = Vec::new();
    // Split into <response> blocks regardless of prefix (d:response, D:response...).
    let mut rest = body;
    loop {
        let Some(start) = find_response_start(rest) else {
            break;
        };
        let after = &rest[start..];
        let end = find_response_end(after).unwrap_or(after.len());
        let block = &after[..end];
        if let Some(href) = extract_element_text(block, "href") {
            let decoded = percent_decode(href.trim());
            let name = decoded.trim_end_matches('/').rsplit('/').next().unwrap_or("");
            if name.ends_with(&format!(
                ".{}",
                nomifun_common::data_backup::BACKUP_FILE_EXTENSION
            )) {
                entries.push(WebDavEntry {
                    name: name.to_owned(),
                    bytes: extract_element_text(block, "getcontentlength")
                        .and_then(|value| value.trim().parse().ok()),
                    modified: extract_element_text(block, "getlastmodified")
                        .map(|value| value.trim().to_owned()),
                });
            }
        }
        rest = &after[end..];
    }
    entries.sort_by(|a, b| b.name.cmp(&a.name));
    entries
}

fn find_response_start(body: &str) -> Option<usize> {
    let lower = body.to_ascii_lowercase();
    let mut search_from = 0;
    loop {
        let index = lower[search_from..].find("response>")? + search_from;
        // Opening tag: the char before "response>" region starts with '<'
        // and is not a closing "</...response>".
        let tag_start = lower[..index].rfind('<')?;
        if !lower[tag_start..].starts_with("</") {
            return Some(tag_start);
        }
        search_from = index + "response>".len();
    }
}

fn find_response_end(body: &str) -> Option<usize> {
    let lower = body.to_ascii_lowercase();
    let mut search_from = 0;
    loop {
        let index = lower[search_from..].find("response>")? + search_from;
        let tag_start = lower[..index].rfind('<')?;
        if lower[tag_start..].starts_with("</") {
            return Some(index + "response>".len());
        }
        search_from = index + "response>".len();
    }
}

fn extract_element_text(block: &str, local_name: &str) -> Option<String> {
    let lower = block.to_ascii_lowercase();
    let open_needle = format!("{local_name}>");
    let mut search_from = 0;
    loop {
        let index = lower[search_from..].find(&open_needle)? + search_from;
        let tag_start = lower[..index].rfind('<')?;
        if lower[tag_start..].starts_with("</") {
            search_from = index + open_needle.len();
            continue;
        }
        let value_start = index + open_needle.len();
        let value_end = lower[value_start..].find('<')? + value_start;
        return Some(block[value_start..value_end].to_owned());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_propfind_listing() {
        let body = r#"<?xml version="1.0"?>
        <d:multistatus xmlns:d="DAV:">
          <d:response><d:href>/dav/nomifun/</d:href><d:propstat><d:prop>
            <d:resourcetype><d:collection/></d:resourcetype></d:prop></d:propstat></d:response>
          <d:response><d:href>/dav/nomifun/nomifun-backup-20261220-120000.nfbak</d:href>
            <d:propstat><d:prop><d:getcontentlength>12345</d:getcontentlength>
            <d:getlastmodified>Sun, 20 Dec 2026 12:00:00 GMT</d:getlastmodified>
            </d:prop></d:propstat></d:response>
          <d:response><d:href>/dav/nomifun/readme.txt</d:href></d:response>
        </d:multistatus>"#;
        let entries = parse_propfind(body);
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].name, "nomifun-backup-20261220-120000.nfbak");
        assert_eq!(entries[0].bytes, Some(12345));
    }

    #[test]
    fn rejects_path_escaping_names() {
        assert!(validate_backup_name("../evil.nfbak").is_err());
        assert!(validate_backup_name("a/b.nfbak").is_err());
        assert!(validate_backup_name("backup.zip").is_err());
        assert!(validate_backup_name("nomifun-backup-1.nfbak").is_ok());
    }
}
