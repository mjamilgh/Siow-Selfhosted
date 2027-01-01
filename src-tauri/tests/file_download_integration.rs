//! Download regression tests for `/api/files/{id}`:
//! exact bytes / SHA-256 for every supported attachment class, original
//! filename preservation (Persian/Unicode, spaces, special characters,
//! uncommon extensions), zero-byte and large streamed files, HTTP Range
//! resume after an interrupted transfer, channel/DM authorization, and
//! unauthorized / revoked-session / missing-file error paths.
#![cfg(feature = "host-edition")]

mod social_support;

use std::path::Path;
use std::time::Duration;

use futures_util::StreamExt;
use reqwest::header::{
    ACCEPT_RANGES, CONTENT_DISPOSITION, CONTENT_LENGTH, CONTENT_RANGE, CONTENT_TYPE, RANGE,
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use social_support::*;

// ----------------------------------------------------------------- helpers

fn sha256_hex(bytes: &[u8]) -> String {
    hex::encode(Sha256::digest(bytes))
}

async fn fetch_file(
    client: &reqwest::Client,
    url: &str,
    token: Option<&str>,
) -> (reqwest::StatusCode, reqwest::header::HeaderMap, Vec<u8>) {
    let mut req = client.get(url);
    if let Some(t) = token {
        req = req.bearer_auth(t);
    }
    let res = req.send().await.unwrap();
    let status = res.status();
    let headers = res.headers().clone();
    let bytes = res.bytes().await.unwrap().to_vec();
    (status, headers, bytes)
}

async fn api_request(
    client: &reqwest::Client,
    method: &str,
    url: &str,
    token: Option<&str>,
    body: Option<Value>,
) -> (reqwest::StatusCode, Value) {
    let method = reqwest::Method::from_bytes(method.as_bytes()).unwrap();
    let mut req = client.request(method, url);
    if let Some(t) = token {
        req = req.bearer_auth(t);
    }
    if let Some(b) = body {
        req = req.json(&b);
    }
    let res = req.send().await.unwrap();
    let status = res.status();
    (status, json_body(res).await)
}

fn stored_files(dir: &Path) -> Vec<String> {
    let mut names: Vec<String> = std::fs::read_dir(dir)
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().to_string())
        .collect();
    names.sort();
    names
}

/// Extract and percent-decode the RFC 5987 `filename*` value from a
/// `Content-Disposition` header.
fn decoded_filename_star(disp: &str) -> String {
    let marker = "filename*=UTF-8''";
    let idx = disp.find(marker).unwrap_or_else(|| panic!("missing filename*: {disp}"));
    let encoded = &disp[idx + marker.len()..];
    let encoded = encoded.split(';').next().unwrap_or(encoded);
    percent_encoding::percent_decode_str(encoded)
        .decode_utf8()
        .unwrap_or_else(|e| panic!("filename* is not valid UTF-8: {disp}: {e}"))
        .to_string()
}

// ---------------------------------------------------- test 1: types & names

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn downloads_preserve_exact_bytes_original_names_and_types() {
    let (handle, _dir, base, alice, bob, carol) = social_fixture().await;
    let client = http();
    let owner_token = handle.info.bootstrap_token.clone().expect("bootstrap token");

    let binary: Vec<u8> = (0..1536usize).map(|i| ((i * 37 + 11) % 256) as u8).collect();
    let png = vec![0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0];
    let mp4 = vec![0, 0, 0, 24, b'f', b't', b'y', b'p', b'm', b'p', b'4', b'2', 1, 2, 3, 4];
    let mp3 = vec![b'I', b'D', b'3', 4, 0, 0, 0, 0, 0, 0, 0, 1, 2, 3];
    let docx = vec![b'P', b'K', 3, 4, 20, 0, 6, 0, 8, 0];

    // (filename, bytes, expected MIME, expected inline disposition)
    let cases: Vec<(&str, Vec<u8>, &str, bool)> = vec![
        (
            "Quarterly report (final) #1 & notes.txt",
            b"line one\nline two\n".to_vec(),
            "text/plain; charset=utf-8",
            false,
        ),
        (
            "R&D budget [final] (v2) + notes #1, 50% off = ok.txt",
            b"special characters must survive\n".to_vec(),
            "text/plain; charset=utf-8",
            false,
        ),
        (
            "گزارش نهایی — نسخه ۲.txt",
            "متن فارسی برای آزمایش دانلود دقیق فایل.\n".as_bytes().to_vec(),
            "text/plain; charset=utf-8",
            false,
        ),
        (
            "عکس‌های سفر ۱۴۰۳ (۱).png",
            png.clone(),
            "image/png",
            true,
        ),
        ("Vacation clip (final).mp4", mp4.clone(), "video/mp4", true),
        ("voice note 01.mp3", mp3.clone(), "audio/mpeg", true),
        ("contract final.pdf", b"%PDF-1.4\n1 0 obj\n".to_vec(), "application/pdf", true),
        ("report.docx", docx.clone(), "application/vnd.openxmlformats-officedocument.wordprocessingml.document", false),
        ("backup 2026.zip", binary.clone(), "application/zip", false),
        ("logs.tar.gz", b"\x1f\x8b\x08\x00fake-gzip".to_vec(), "application/octet-stream", false),
        ("archive.backup.q7z", binary.clone(), "application/octet-stream", false),
        ("README", b"no extension here\n".to_vec(), "application/octet-stream", false),
        ("payload.bin", binary.clone(), "application/octet-stream", false),
        ("empty file (zero).dat", Vec::new(), "application/octet-stream", false),
        (
            "پیام مستقیم (۲) — محرمانه.bin",
            (0..=255u8).collect::<Vec<u8>>(),
            "application/octet-stream",
            false,
        ),
    ];

    for (idx, (name, data, expected_mime, expected_inline)) in cases.iter().enumerate() {
        let (status, att) = upload(&client, &base, &alice.token, name, data).await;
        assert_eq!(status, 200, "upload {name:?} failed: {att}");
        assert_eq!(att["filename"], *name, "original filename must be preserved");
        assert_eq!(att["mime"], *expected_mime, "mime for {name:?}");
        assert_eq!(att["size"], data.len() as i64, "size for {name:?}");
        let att_id = att["id"].as_str().unwrap();
        assert_eq!(att["url"], format!("/api/files/{att_id}"));

        let url = format!("{base}/api/files/{att_id}");
        let auth_url = format!("{url}?token={}", alice.token);
        let (status, headers, bytes) = fetch_file(&client, &auth_url, None).await;
        assert_eq!(status, 200, "download {name:?} failed");
        assert_eq!(
            sha256_hex(&bytes),
            sha256_hex(data),
            "downloaded bytes for {name:?} must match the uploaded bytes"
        );
        assert_eq!(bytes.len(), data.len());
        assert_eq!(
            headers.get(CONTENT_LENGTH).unwrap().to_str().unwrap(),
            data.len().to_string(),
            "content-length for {name:?}"
        );
        assert_eq!(headers.get(CONTENT_TYPE).unwrap().to_str().unwrap(), *expected_mime);
        assert_eq!(headers.get(ACCEPT_RANGES).unwrap().to_str().unwrap(), "bytes");
        assert_eq!(headers.get("x-content-type-options").unwrap().to_str().unwrap(), "nosniff");
        assert_eq!(
            headers.get("content-security-policy").unwrap().to_str().unwrap(),
            "default-src 'none'; sandbox"
        );
        let disp = headers.get(CONTENT_DISPOSITION).unwrap().to_str().unwrap();
        assert!(disp.is_ascii(), "header must stay ASCII: {disp}");
        if *expected_inline {
            assert!(disp.starts_with("inline;"), "disposition for {name:?}: {disp}");
        } else {
            assert!(disp.starts_with("attachment;"), "disposition for {name:?}: {disp}");
        }
        assert_eq!(
            decoded_filename_star(disp),
            *name,
            "filename* must round-trip the original name for {name:?}"
        );

        // The very first case is also checked via bearer auth, anonymous
        // rejection and an empty-vs-range sanity check.
        if idx == 0 {
            let (status, headers, bearer_bytes) =
                fetch_file(&client, &url, Some(&alice.token)).await;
            assert_eq!(status, 200);
            assert_eq!(sha256_hex(&bearer_bytes), sha256_hex(data));
            assert_eq!(decoded_filename_star(
                headers.get(CONTENT_DISPOSITION).unwrap().to_str().unwrap()
            ), *name);

            let (status, _, _) = fetch_file(&client, &url, None).await;
            assert_eq!(status, 401, "unauthenticated download must be rejected");
            let (status, _, _) = fetch_file(&client, &url, Some("not-a-real-token")).await;
            assert_eq!(status, 401, "invalid bearer token must be rejected");

            let res = client
                .get(&url)
                .bearer_auth(&alice.token)
                .header(RANGE, "bytes=0-3")
                .send()
                .await
                .unwrap();
            assert_eq!(res.status(), 206);
            assert_eq!(res.headers().get(CONTENT_RANGE).unwrap(), "bytes 0-3/18");
            assert_eq!(res.bytes().await.unwrap().as_ref(), b"line");
        }

        if data.is_empty() {
            let res = client
                .get(&url)
                .bearer_auth(&alice.token)
                .header(RANGE, "bytes=0-0")
                .send()
                .await
                .unwrap();
            assert_eq!(res.status(), 416, "zero-byte files cannot satisfy a range");
            assert_eq!(res.headers().get(CONTENT_RANGE).unwrap(), "bytes */0");
        }
    }

    // ------------------------------------------------ channel attachment
    let channel_name = "کانال عمومی گزارش (نهایی).txt";
    let channel_data = b"channel attachment bytes\n".to_vec();
    let (status, ch_att) = upload(&client, &base, &alice.token, channel_name, &channel_data).await;
    assert_eq!(status, 200, "channel upload failed: {ch_att}");
    let ch_att_id = ch_att["id"].as_str().unwrap().to_string();
    let (status, msg) = post_json(
        &client,
        &format!("{base}/api/channels/general/messages"),
        &alice.token,
        json!({ "content": "", "client_id": "dl-channel-1", "attachment_ids": [ch_att_id] }),
    )
    .await;
    assert_eq!(status, 200, "channel attachment message failed: {msg}");
    assert_eq!(msg["attachments"][0]["id"], ch_att_id.as_str());
    assert_eq!(msg["attachments"][0]["filename"], channel_name);
    let ch_url = format!("{base}/api/files/{ch_att_id}");

    // Another member with view access can download via bearer and query token.
    let (status, headers, bytes) = fetch_file(&client, &ch_url, Some(&bob.token)).await;
    assert_eq!(status, 200, "bob should be able to download channel attachment");
    assert_eq!(sha256_hex(&bytes), sha256_hex(&channel_data));
    assert_eq!(
        decoded_filename_star(headers.get(CONTENT_DISPOSITION).unwrap().to_str().unwrap()),
        channel_name
    );
    let (status, _, bytes) = fetch_file(&client, &format!("{ch_url}?token={}", carol.token), None).await;
    assert_eq!(status, 200);
    assert_eq!(sha256_hex(&bytes), sha256_hex(&channel_data));
    let (status, _, _) = fetch_file(&client, &ch_url, None).await;
    assert_eq!(status, 401);
    let (status, _, _) = fetch_file(&client, &ch_url, Some("bogus-token")).await;
    assert_eq!(status, 401);

    // -------------------------------------------- private channel denial
    let (status, vault) = post_json(
        &client,
        &format!("{base}/api/channels"),
        &owner_token,
        json!({ "name": "vault-files", "kind": "text" }),
    )
    .await;
    assert_eq!(status, 200, "create private channel failed: {vault}");
    let vault_id = vault["id"].as_str().unwrap().to_string();
    let vault_data = binary.clone();
    let (status, vault_att) = upload(
        &client,
        &base,
        &owner_token,
        "vault (secret) payload.bin",
        &vault_data,
    )
    .await;
    assert_eq!(status, 200, "vault upload failed: {vault_att}");
    let vault_att_id = vault_att["id"].as_str().unwrap().to_string();
    let (status, msg) = post_json(
        &client,
        &format!("{base}/api/channels/{vault_id}/messages"),
        &owner_token,
        json!({ "content": "", "client_id": "dl-vault-1", "attachment_ids": [vault_att_id] }),
    )
    .await;
    assert_eq!(status, 200, "vault attachment message failed: {msg}");
    let (status, matrix) = api_request(
        &client,
        "PUT",
        &format!("{base}/api/channels/{vault_id}/permissions"),
        Some(&owner_token),
        Some(json!({ "entries": [
            { "target_type": "role", "target_id": "member", "permission": "view_channel", "allow": false }
        ] })),
    )
    .await;
    assert_eq!(status, 200, "deny view failed: {matrix}");
    let vault_url = format!("{base}/api/files/{vault_att_id}");
    let (status, _, _) = fetch_file(&client, &vault_url, Some(&alice.token)).await;
    assert_eq!(status, 404, "members who cannot view a channel must not download its files");
    let (status, _, _) = fetch_file(&client, &format!("{vault_url}?token={}", bob.token), None).await;
    assert_eq!(status, 404);
    let (status, _, bytes) = fetch_file(&client, &vault_url, Some(&owner_token)).await;
    assert_eq!(status, 200, "owner bypasses channel visibility overrides");
    assert_eq!(sha256_hex(&bytes), sha256_hex(&vault_data));

    // ----------------------------------------------------- DM attachment
    make_friends(&client, &base, &alice, &bob).await;
    let conv = open_dm(&client, &base, &alice.token, &bob.id).await;
    let conv_id = conv["id"].as_str().unwrap().to_string();
    let dm_name = "پیام مستقیم (۱) — گزارش نهایی.bin";
    let dm_data: Vec<u8> = (0..=255u8).rev().collect();
    let (status, dm_att) = upload(&client, &base, &alice.token, dm_name, &dm_data).await;
    assert_eq!(status, 200, "DM upload failed: {dm_att}");
    assert_eq!(dm_att["filename"], dm_name);
    let dm_att_id = dm_att["id"].as_str().unwrap().to_string();
    let (status, dm_msg) = post_json(
        &client,
        &format!("{base}/api/dms/{conv_id}/messages"),
        &alice.token,
        json!({ "content": "", "client_id": "dl-dm-1", "attachment_ids": [dm_att_id] }),
    )
    .await;
    assert_eq!(status, 200, "DM attachment message failed: {dm_msg}");
    assert_eq!(dm_msg["attachments"][0]["id"], dm_att_id.as_str());
    assert_eq!(dm_msg["attachments"][0]["filename"], dm_name);
    let dm_url = format!("{base}/api/files/{dm_att_id}");
    for token in [&alice.token, &bob.token] {
        let (status, headers, bytes) = fetch_file(&client, &dm_url, Some(token)).await;
        assert_eq!(status, 200, "DM participants must be able to download");
        assert_eq!(sha256_hex(&bytes), sha256_hex(&dm_data));
        assert_eq!(
            decoded_filename_star(headers.get(CONTENT_DISPOSITION).unwrap().to_str().unwrap()),
            dm_name
        );
    }
    let (status, _, _) = fetch_file(&client, &dm_url, Some(&carol.token)).await;
    assert_eq!(status, 404, "non-participants must not download DM attachments");
    let (status, _, _) = fetch_file(&client, &format!("{dm_url}?token={}", carol.token), None).await;
    assert_eq!(status, 404);
    let (status, _, _) = fetch_file(&client, &dm_url, None).await;
    assert_eq!(status, 401);

    // q7z / gz are valid storage types even though they are served as
    // application/octet-stream; make sure the archive bytes were exact too.
    let (status, att) = upload(&client, &base, &alice.token, "bundle.tar.gz", &binary).await;
    assert_eq!(status, 200);
    let (status, headers, bytes) =
        fetch_file(&client, &format!("{base}/api/files/{}", att["id"].as_str().unwrap()), Some(&alice.token)).await;
    assert_eq!(status, 200);
    assert_eq!(sha256_hex(&bytes), sha256_hex(&binary));
    assert!(headers
        .get(CONTENT_DISPOSITION)
        .unwrap()
        .to_str()
        .unwrap()
        .contains("filename=\"bundle.tar.gz\""));
}

// -------------------------------------------- test 2: large + interruption

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn large_downloads_stream_exactly_and_resume_after_interruption() {
    const MAX_UPLOAD: u64 = 6 * 1024 * 1024;
    let (handle, _dir) = start_test_server(4, MAX_UPLOAD).await;
    let base = handle.info.local_url.clone();
    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(60))
        .build()
        .unwrap();
    let owner_token = handle.info.bootstrap_token.clone().expect("bootstrap token");
    let invite = handle.info.active_invite_code.clone().expect("bootstrap invite");
    let alice = add_member(&client, &base, &owner_token, Some(&invite), "alice", "Alice").await;

    // Exactly at the configured upload ceiling: there is no smaller
    // download-specific limit in the file endpoint.
    let len = MAX_UPLOAD as usize;
    let mut data = vec![0u8; len];
    let mut state: u64 = 0x9E37_79B9_7F4A_7C15;
    for chunk in data.chunks_mut(8) {
        state ^= state << 13;
        state ^= state >> 7;
        state ^= state << 17;
        let bytes = state.to_le_bytes();
        chunk.copy_from_slice(&bytes[..chunk.len()]);
    }
    let expected_hash = sha256_hex(&data);

    let (status, att) = upload(&client, &base, &alice.token, "بزرگ (آزمایش).bin", &data).await;
    assert_eq!(status, 200, "large upload failed: {att}");
    assert_eq!(att["filename"], "بزرگ (آزمایش).bin");
    assert_eq!(att["size"], len as i64);
    let url = format!("{base}/api/files/{}", att["id"].as_str().unwrap());

    // Full streamed download: verify headers, chunking and SHA-256.
    let res = client.get(&url).bearer_auth(&alice.token).send().await.unwrap();
    assert_eq!(res.status(), 200);
    assert_eq!(
        res.headers().get(CONTENT_LENGTH).unwrap().to_str().unwrap(),
        len.to_string()
    );
    let mut hasher = Sha256::new();
    let mut total = 0usize;
    let mut chunks = 0usize;
    let mut stream = res.bytes_stream();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.expect("stream chunk");
        hasher.update(&chunk);
        total += chunk.len();
        chunks += 1;
    }
    assert_eq!(total, len, "large download must not be truncated");
    assert!(chunks > 1, "large downloads must stream in multiple chunks (got {chunks})");
    assert_eq!(hex::encode(hasher.finalize()), expected_hash);

    // Interrupted transfer: read a prefix and drop the connection.
    let res = client.get(&url).bearer_auth(&alice.token).send().await.unwrap();
    assert_eq!(res.status(), 200);
    let mut stream = res.bytes_stream();
    let mut partial: Vec<u8> = Vec::new();
    let prefix_target = 190 * 1024;
    while partial.len() < prefix_target {
        let chunk = stream.next().await.expect("prefix chunk").expect("prefix chunk ok");
        partial.extend_from_slice(&chunk);
    }
    drop(stream); // simulates a dropped client connection / interrupted save

    // Retry from scratch: the server is unaffected and returns exact bytes.
    let (status, _, full) = fetch_file(&client, &url, Some(&alice.token)).await;
    assert_eq!(status, 200, "retry after interruption must succeed");
    assert_eq!(full.len(), len);
    assert_eq!(sha256_hex(&full), expected_hash);

    // Resume using HTTP Range from the partially written byte count; applying
    // the slice to the saved prefix must reproduce the original file.
    assert!(partial.len() < len);
    let start = partial.len();
    let res = client
        .get(&url)
        .bearer_auth(&alice.token)
        .header(RANGE, format!("bytes={start}-"))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 206, "range resume must be accepted");
    assert_eq!(
        res.headers().get(CONTENT_RANGE).unwrap().to_str().unwrap(),
        format!("bytes {start}-{}/{}", len - 1, len)
    );
    assert_eq!(
        res.headers().get(CONTENT_LENGTH).unwrap().to_str().unwrap(),
        (len - start).to_string()
    );
    let rest = res.bytes().await.unwrap();
    partial.extend_from_slice(&rest);
    assert_eq!(partial.len(), len);
    assert_eq!(sha256_hex(&partial), expected_hash);

    // Query-token auth (used by media elements) also works for the large file.
    let res = client
        .get(format!("{url}?token={}", alice.token))
        .header(RANGE, format!("bytes={}-{}", len - 16, len - 1))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 206);
    assert_eq!(
        res.headers().get(CONTENT_RANGE).unwrap().to_str().unwrap(),
        format!("bytes {}-{}/{}", len - 16, len - 1, len)
    );
    assert_eq!(res.bytes().await.unwrap().as_ref(), &data[len - 16..]);
}

// ------------------------------------ test 3: missing / revoked / disk loss

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn download_reports_missing_revoked_and_unavailable_files() {
    let (handle, _dir, base, alice, _bob, _carol) = social_fixture().await;
    let client = http();
    let owner_token = handle.info.bootstrap_token.clone().expect("bootstrap token");

    let (status, att) = upload(&client, &base, &owner_token, "gone.txt", b"temporary bytes").await;
    assert_eq!(status, 200);
    let att_id = att["id"].as_str().unwrap().to_string();
    let url = format!("{base}/api/files/{att_id}");

    // Unknown attachment id.
    let (status, _, body) = fetch_file(&client, &format!("{base}/api/files/does-not-exist"), Some(&alice.token)).await;
    assert_eq!(status, 404);
    let json: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(json["error"], "file not found");

    // Revoked session token (logout behaves like an expired session).
    let dave = add_member(&client, &base, &owner_token, None, "dave", "Dave").await;
    let (status, _) = post_json(&client, &format!("{base}/api/auth/logout"), &dave.token, json!({})).await;
    assert_eq!(status, 200, "logout failed");
    let (status, _, body) = fetch_file(&client, &url, Some(&dave.token)).await;
    assert_eq!(status, 401, "a revoked session must not download files");
    assert!(!body.is_empty());
    let (status, _, _) = fetch_file(&client, &format!("{url}?token={}", dave.token), None).await;
    assert_eq!(status, 401, "a revoked query token must not download files");

    // Stored file removed from disk: authenticated metadata lookup succeeds,
    // but the response is a clear 404 instead of an empty/partial file.
    let files_dir = Path::new(&handle.info.files_dir);
    let before = stored_files(files_dir);
    let (status, second) = upload(&client, &base, &alice.token, "on-disk.txt", b"stored bytes").await;
    assert_eq!(status, 200);
    let second_id = second["id"].as_str().unwrap().to_string();
    let after = stored_files(files_dir);
    let created: Vec<&String> = after.iter().filter(|f| !before.contains(f)).collect();
    assert_eq!(created.len(), 1, "expected one stored file for the upload");
    std::fs::remove_file(files_dir.join(created[0])).unwrap();
    let (status, _, body) = fetch_file(
        &client,
        &format!("{base}/api/files/{second_id}"),
        Some(&alice.token),
    )
    .await;
    assert_eq!(status, 404, "missing stored file must report 404");
    let json: Value = serde_json::from_slice(&body).unwrap();
    assert!(
        json["error"].as_str().unwrap_or("").contains("no longer available"),
        "missing stored file should explain it is unavailable: {json}"
    );
}
