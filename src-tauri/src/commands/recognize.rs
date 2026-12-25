//! 听歌识曲命令。Windows 在声卡上采集话筒或正在播放的声音。
//! 其他系统返回 WEB_CAPTURE，由界面用系统录音接口采集后再把 PCM 送回来。

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::Engine as _;
use serde::Serialize;
use tauri::{AppHandle, Emitter};

use crate::recognize::{self, CaptureMode, RecognizedMeta};

static SESSION_GEN: AtomicU64 = AtomicU64::new(0);
static ACTIVE_STOP: Mutex<Option<Arc<AtomicBool>>> = Mutex::new(None);

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct RecognizeHit {
    pub title: String,
    pub artist: String,
    pub album: String,
    pub cover: String,
}

impl From<RecognizedMeta> for RecognizeHit {
    fn from(meta: RecognizedMeta) -> Self {
        Self {
            title: meta.title,
            artist: meta.artist,
            album: meta.album,
            cover: meta.cover,
        }
    }
}

fn hit_from(meta: RecognizedMeta) -> RecognizeHit {
    RecognizeHit::from(meta)
}

/// 界面已经采好的 16kHz 单声道小端 PCM，Base64。
#[tauri::command]
pub async fn recognize_pcm(pcm_base64: String) -> Result<Option<RecognizeHit>, String> {
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(pcm_base64.trim())
        .map_err(|_| "音频数据无法解析".to_string())?;
    if bytes.len() < 4 || bytes.len() % 2 != 0 {
        return Err("音频太短".into());
    }
    let mut samples = Vec::with_capacity(bytes.len() / 2);
    for chunk in bytes.chunks_exact(2) {
        samples.push(i16::from_le_bytes([chunk[0], chunk[1]]));
    }
    let recognized =
        tokio::task::spawn_blocking(move || recognize::recognize_pcm_16k(&samples, true))
            .await
            .map_err(|err| err.to_string())??;
    Ok(recognized.map(hit_from))
}

#[tauri::command]
pub fn recognize_stop() {
    SESSION_GEN.fetch_add(1, Ordering::SeqCst);
    if let Ok(mut guard) = ACTIVE_STOP.lock() {
        if let Some(flag) = guard.take() {
            flag.store(true, Ordering::Release);
        }
    }
}

/// `mode`: `mic` 话筒，`loopback` 本机正在播放。
#[tauri::command]
pub async fn recognize_start(app: AppHandle, mode: Option<String>) -> Result<RecognizeHit, String> {
    recognize_stop();
    let gen = SESSION_GEN.fetch_add(1, Ordering::SeqCst) + 1;
    let stop = Arc::new(AtomicBool::new(false));
    if let Ok(mut guard) = ACTIVE_STOP.lock() {
        *guard = Some(stop.clone());
    }
    let capture_mode = CaptureMode::from_str(mode.as_deref().unwrap_or("loopback"));
    let task_app = app.clone();
    let result = tokio::task::spawn_blocking(move || {
        let recognized = run_session(&task_app, gen, stop.clone(), capture_mode);
        if let Ok(mut guard) = ACTIVE_STOP.lock() {
            if guard.as_ref().is_some_and(|flag| Arc::ptr_eq(flag, &stop)) {
                *guard = None;
            }
        }
        recognized
    })
    .await
    .map_err(|err| err.to_string())?;
    result
}

fn run_session(
    app: &AppHandle,
    gen: u64,
    stop: Arc<AtomicBool>,
    mode: CaptureMode,
) -> Result<RecognizeHit, String> {
    let matched: Arc<Mutex<Option<RecognizedMeta>>> = Arc::new(Mutex::new(None));
    let probe_busy = Arc::new(AtomicBool::new(false));
    let shazam_tried = Arc::new(AtomicBool::new(false));
    let probe_err: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
    let mut next_probe_samples: usize = 16_000 * 3 + 8_000;
    let mut probe_round: u32 = 0;

    let _pcm = recognize::capture_stream(
        mode,
        Duration::from_secs(12),
        stop.clone(),
        |tick| {
            if SESSION_GEN.load(Ordering::SeqCst) != gen {
                return;
            }
            let phase = if probe_busy.load(Ordering::Acquire) {
                "identifying"
            } else {
                "listening"
            };
            let _ = app.emit(
                "recognize-tick",
                serde_json::json!({
                    "phase": phase,
                    "level": tick.level,
                    "elapsedMs": tick.elapsed_ms,
                    "activeMs": tick.active_ms,
                    "hasSignal": tick.has_signal,
                }),
            );
        },
        |samples| {
            if matched
                .lock()
                .ok()
                .and_then(|guard| guard.clone())
                .is_some()
            {
                return true;
            }
            if samples.len() >= next_probe_samples && !probe_busy.swap(true, Ordering::AcqRel) {
                probe_round += 1;
                next_probe_samples += 16_000 * 3;
                let allow_shazam = probe_round >= 3 && !shazam_tried.swap(true, Ordering::AcqRel);
                let snapshot = samples.to_vec();
                let matched_slot = matched.clone();
                let busy = probe_busy.clone();
                let err_slot = probe_err.clone();
                std::thread::spawn(move || {
                    match recognize::recognize_pcm_16k(&snapshot, allow_shazam) {
                        Ok(Some(meta)) => {
                            if let Ok(mut guard) = matched_slot.lock() {
                                *guard = Some(meta);
                            }
                        }
                        Ok(None) => {}
                        Err(err) => {
                            if let Ok(mut guard) = err_slot.lock() {
                                *guard = Some(err);
                            }
                        }
                    }
                    busy.store(false, Ordering::Release);
                });
            }
            matched
                .lock()
                .ok()
                .and_then(|guard| guard.clone())
                .is_some()
        },
    )?;

    if SESSION_GEN.load(Ordering::SeqCst) != gen || stop.load(Ordering::Acquire) {
        if matched
            .lock()
            .ok()
            .and_then(|guard| guard.clone())
            .is_none()
        {
            return Err("CANCELLED".into());
        }
    }

    let deadline = std::time::Instant::now() + Duration::from_millis(2500);
    while probe_busy.load(Ordering::Acquire) && std::time::Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(40));
    }

    if let Some(meta) = matched.lock().ok().and_then(|guard| guard.clone()) {
        return Ok(hit_from(meta));
    }
    if let Some(err) = probe_err.lock().ok().and_then(|guard| guard.clone()) {
        return Err(err);
    }
    Err("NO_MATCH".into())
}
