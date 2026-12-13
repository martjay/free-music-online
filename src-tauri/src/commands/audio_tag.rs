// 音频标签写入：下载完成后嵌入封面与歌词（lofty 多格式尽力而为）。
//
// - write_audio_meta：封面 URL 由 Rust 侧直接下载（http_request 通道只支持文本，二进制走不了）；
//   歌词与封面按文件主标签格式写入：
//      mp3 → ID3v2（USLT 歌词帧 + APIC 封面帧）
//      m4a → MP4 ilst（©lyr 歌词 + covr 封面）
//      flac/ogg/opus → VorbisComments（UNSYNCEDLYRICS / METADATA_BLOCK_PICTURE）
// - 无主标签时按文件格式新建标签容器；任一环节失败只返回 Err，由前端告警，不影响已完成的下载。

use std::time::Duration;

use lofty::config::WriteOptions;
use lofty::file::{AudioFile, TaggedFileExt};
use lofty::picture::{MimeType, Picture, PictureType};
use lofty::probe::Probe;
use lofty::tag::{ItemKey, Tag};

#[tauri::command]
pub async fn write_audio_meta(
    file_path: String,
    cover_url: Option<String>,
    lyrics: Option<String>,
) -> Result<(), String> {
    let lyrics = lyrics.filter(|t| !t.trim().is_empty());

    // 封面在异步阶段下载；失败仅意味着这次只写歌词
    let cover = match cover_url.filter(|u| u.starts_with("http")) {
        Some(url) => download_cover(&url).await.ok(),
        None => None,
    };

    if cover.is_none() && lyrics.is_none() {
        return Ok(());
    }

    // lofty 读写是同步 IO，放到阻塞线程池执行
    tauri::async_runtime::spawn_blocking(move || write_tags(&file_path, cover, lyrics))
        .await
        .map_err(|e| e.to_string())?
}

const MAX_COVER_BYTES: usize = 10 * 1024 * 1024;

fn cover_referer(url: &reqwest::Url) -> Option<&'static str> {
    let host = url.host_str()?;
    let belongs_to =
        |domain: &str| host.eq_ignore_ascii_case(domain) || host.ends_with(&format!(".{domain}"));
    if belongs_to("163.com") || belongs_to("126.net") {
        Some("https://music.163.com/")
    } else if belongs_to("qq.com") || belongs_to("qpic.cn") || belongs_to("gtimg.cn") {
        Some("https://y.qq.com/")
    } else if belongs_to("kuwo.cn") || belongs_to("kuwo.com") {
        Some("https://www.kuwo.cn/")
    } else if belongs_to("kugou.com") {
        Some("https://www.kugou.com/")
    } else if belongs_to("migu.cn") || belongs_to("cmvideo.cn") {
        Some("https://music.migu.cn/")
    } else {
        None
    }
}

async fn download_cover(url: &str) -> Result<(Vec<u8>, MimeType), String> {
    let url = reqwest::Url::parse(url).map_err(|e| e.to_string())?;
    if url.scheme() != "https" && url.scheme() != "http" {
        return Err("封面地址无效".to_string());
    }
    let detected = super::http_proxy::detect_system_proxy();
    let proxy = super::http_proxy::parse_outbound_proxy(detected.as_deref())?;
    let client = super::http_proxy::apply_async_proxy(
        reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::limited(5))
            .timeout(Duration::from_secs(15))
            .connect_timeout(Duration::from_secs(8)),
        proxy,
    )
    .build()
    .map_err(|e| e.to_string())?;

    let mut request = client
        .get(url.clone())
        .header(
            reqwest::header::USER_AGENT,
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
        )
        .header(reqwest::header::ACCEPT, "image/*");
    if let Some(referer) = cover_referer(&url) {
        request = request.header(reqwest::header::REFERER, referer);
    }
    let mut resp = request.send().await.map_err(|e| e.to_string())?;
    if !resp.status().is_success() {
        return Err(format!("HTTP {}", resp.status().as_u16()));
    }
    if let Some(len) = resp.content_length() {
        if len > MAX_COVER_BYTES as u64 {
            return Err("封面超过 10 MiB 限制".to_string());
        }
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = resp.chunk().await.map_err(|e| e.to_string())? {
        if bytes.len() + chunk.len() > MAX_COVER_BYTES {
            return Err("封面超过 10 MiB 限制".to_string());
        }
        bytes.extend_from_slice(&chunk);
    }
    let mime = cover_mime(&bytes)?;
    Ok((bytes, mime))
}

/// MIME 只认图片魔数。响应头或后缀不能证明下载到的是图片。
fn cover_mime(bytes: &[u8]) -> Result<MimeType, String> {
    if bytes.is_empty() {
        return Err("封面内容为空".to_string());
    }
    if bytes.len() > 3 && bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
        return Ok(MimeType::Jpeg);
    }
    if bytes.len() > 8 && bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        return Ok(MimeType::Png);
    }
    if bytes.len() > 6 && (bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a")) {
        return Ok(MimeType::Gif);
    }
    if bytes.len() > 16
        && bytes.starts_with(b"RIFF")
        && &bytes[8..12] == b"WEBP"
        && matches!(&bytes[12..16], b"VP8 " | b"VP8L" | b"VP8X")
    {
        return Ok(MimeType::from_str("image/webp"));
    }
    Err("封面不是支持的图片内容".to_string())
}

fn write_tags(
    file_path: &str,
    cover: Option<(Vec<u8>, MimeType)>,
    lyrics: Option<String>,
) -> Result<(), String> {
    let mut tagged = Probe::open(file_path)
        .map_err(|e| e.to_string())?
        .read()
        .map_err(|e| e.to_string())?;

    // 无主标签时按文件格式新建（mp3 → ID3v2，m4a → MP4 ilst，flac/ogg → VorbisComments）
    if tagged.primary_tag().is_none() {
        let tag_type = tagged.primary_tag_type();
        tagged.insert_tag(Tag::new(tag_type));
    }

    let tag = tagged
        .primary_tag_mut()
        .ok_or_else(|| "无法创建标签容器".to_string())?;

    if let Some(text) = lyrics {
        // UnsyncLyrics：ID3v2 → USLT 帧，MP4 → ©lyr，Vorbis → UNSYNCEDLYRICS
        tag.insert_text(ItemKey::UnsyncLyrics, text);
    }

    if let Some((data, mime)) = cover {
        // 先清掉同类旧封面再写入，避免重复图
        tag.remove_picture_type(PictureType::CoverFront);
        tag.push_picture(
            Picture::unchecked(data)
                .pic_type(PictureType::CoverFront)
                .mime_type(mime)
                .description("Cover")
                .build(),
        );
    }

    tagged
        .save_to_path(file_path, WriteOptions::default())
        .map_err(|e| e.to_string())
}
