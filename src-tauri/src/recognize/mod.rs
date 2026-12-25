//! 听歌识曲：采集 16kHz PCM，先走网易云音频指纹，未命中再问 Shazam。
//!
//! 指纹与请求格式改编自 RustMusic（Apache-2.0）
//! https://github.com/LingyunStudio/RustMusic
//! 文件 `shazam.rs`、`netease_afp.rs`、Windows 采集循环保留原实现并改了 HTTP 客户端。

mod capture;
mod netease_afp;
mod shazam;

use std::sync::OnceLock;
use std::time::Duration;

pub use capture::{capture_stream, CaptureMode};
pub use shazam::RecognizedMeta;

pub(crate) fn pick<T: Into<String>>(zh: T, _en: impl Into<String>) -> String {
    zh.into()
}

fn direct_client() -> &'static reqwest::blocking::Client {
    static CELL: OnceLock<reqwest::blocking::Client> = OnceLock::new();
    CELL.get_or_init(|| {
        reqwest::blocking::Client::builder()
            .timeout(Duration::from_secs(12))
            .no_proxy()
            .build()
            .expect("recognize direct client")
    })
}

fn proxy_client() -> &'static reqwest::blocking::Client {
    static CELL: OnceLock<reqwest::blocking::Client> = OnceLock::new();
    CELL.get_or_init(|| {
        reqwest::blocking::Client::builder()
            .timeout(Duration::from_secs(12))
            .build()
            .expect("recognize proxy client")
    })
}

/// 网易云指纹优先。`allow_shazam_fallback` 为真时，未命中再请求一次 Shazam。
pub fn recognize_pcm_16k(
    samples_16k: &[i16],
    allow_shazam_fallback: bool,
) -> Result<Option<RecognizedMeta>, String> {
    let mut net_err: Option<String> = None;
    match netease_afp::recognize_pcm_16k(samples_16k) {
        Ok(Some(hit)) => return Ok(Some(hit.meta)),
        Ok(None) => {}
        Err(err) => {
            log::warn!("[recognize] netease afp error: {err}");
            net_err = Some(err);
        }
    }

    if allow_shazam_fallback && !shazam::is_rate_limited() {
        match shazam::recognize_pcm_16k(samples_16k) {
            Ok(Some(meta)) => return Ok(Some(meta)),
            Ok(None) => {}
            Err(err) => {
                log::warn!("[recognize] shazam fallback error: {err}");
                if net_err.is_none() {
                    return Err(err);
                }
            }
        }
    }

    if let Some(err) = net_err {
        return Err(err);
    }
    Ok(None)
}
