use serde::Deserialize;

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Policy {
    Off,
    Wifi,
    Always,
}

impl Policy {
    pub(crate) fn allows(self, wifi: impl FnOnce() -> bool) -> bool {
        match self {
            Self::Off => false,
            Self::Always => true,
            Self::Wifi => wifi(),
        }
    }
}

#[cfg(any(target_os = "macos", windows, test))]
use std::time::{Duration, Instant};

#[cfg(any(target_os = "macos", windows, test))]
const PROBE_TIMEOUT: Duration = Duration::from_secs(3);
#[cfg(any(target_os = "macos", windows, test))]
const MAX_PROBE_STDOUT_BYTES: u64 = 256 * 1024;

#[cfg(any(target_os = "macos", windows, test))]
fn run_probe_stdout(cmd: &mut std::process::Command, timeout: Duration) -> Option<String> {
    use std::io::Read;
    use std::process::Stdio;
    if timeout.is_zero() {
        return None;
    }
    let mut child = cmd
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let mut stdout = child.stdout.take()?;
    let reader = std::thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = stdout
            .by_ref()
            .take(MAX_PROBE_STDOUT_BYTES)
            .read_to_end(&mut buf);
        buf
    });
    let deadline = Instant::now() + timeout;
    let mut poll = Duration::from_millis(5);
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) => {
                let now = Instant::now();
                if now >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    break None;
                }
                std::thread::sleep(poll.min(deadline.saturating_duration_since(now)));
                poll = (poll * 2).min(Duration::from_millis(25));
            }
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                break None;
            }
        }
    };
    let status = status?;
    if !status.success() {
        return None;
    }
    let bytes = reader.join().ok()?;
    Some(String::from_utf8_lossy(&bytes).into_owned())
}

#[cfg(target_os = "macos")]
pub(crate) fn uses_wifi() -> bool {
    use std::process::Command;
    let deadline = Instant::now() + PROBE_TIMEOUT;
    let mut route_cmd = Command::new("/sbin/route");
    route_cmd.args(["-n", "get", "1.1.1.1"]);
    let Some(route) = run_probe_stdout(&mut route_cmd, PROBE_TIMEOUT) else {
        return false;
    };
    let remaining = deadline.saturating_duration_since(Instant::now());
    let mut ports_cmd = Command::new("/usr/sbin/networksetup");
    ports_cmd.arg("-listallhardwareports");
    let Some(ports) = run_probe_stdout(&mut ports_cmd, remaining) else {
        return false;
    };
    wifi_route(&route, &ports)
}

#[cfg(any(target_os = "macos", test))]
fn wifi_route(route: &str, ports: &str) -> bool {
    let interface = route
        .lines()
        .find_map(|line| line.trim().strip_prefix("interface: "))
        .map(str::trim);
    interface.is_some_and(|interface| {
        ports.split("\n\n").any(|port| {
            port.lines().any(|line| {
                matches!(
                    line.trim(),
                    "Hardware Port: Wi-Fi" | "Hardware Port: AirPort"
                )
            }) && port
                .lines()
                .any(|line| line.trim().strip_prefix("Device: ") == Some(interface))
        })
    })
}

#[cfg(any(windows, test))]
use std::sync::Mutex;

#[cfg(any(windows, test))]
const WIFI_CACHE_TTL: Duration = Duration::from_secs(30);
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[cfg(any(windows, test))]
type WifiCacheEntry = (Instant, bool);

#[cfg(any(windows, test))]
fn should_refresh_cache(cached: Option<WifiCacheEntry>, now: Instant, ttl: Duration) -> bool {
    match cached {
        Some((checked_at, _)) => now.saturating_duration_since(checked_at) >= ttl,
        None => true,
    }
}

#[cfg(any(windows, test))]
fn cached_uses_wifi(
    cache: &Mutex<Option<WifiCacheEntry>>,
    now: Instant,
    ttl: Duration,
    probe: impl FnOnce() -> Option<bool>,
) -> bool {
    {
        let guard = cache.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((_, is_wifi)) =
            (*guard).filter(|entry| !should_refresh_cache(Some(*entry), now, ttl))
        {
            return is_wifi;
        }
    }
    // 释放缓存锁后再执行子进程探测，避免慢探测或超时阻塞其他线程读写缓存。
    // 探测失败（如 PowerShell 异常或退出非零）时按非 Wi-Fi 处理并缓存，避免每次预加载重复拉起子进程。
    let is_wifi = probe().unwrap_or(false);
    let mut guard = cache.lock().unwrap_or_else(|e| e.into_inner());
    if guard.map_or(true, |(checked_at, _)| now >= checked_at) {
        *guard = Some((now, is_wifi));
    }
    is_wifi
}

#[cfg(any(windows, test))]
fn resolve_powershell_path(system_root: Option<&std::ffi::OsStr>) -> std::path::PathBuf {
    let root = system_root
        .filter(|value| !value.is_empty())
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| std::path::PathBuf::from(r"C:\Windows"));
    root.join("System32")
        .join("WindowsPowerShell")
        .join("v1.0")
        .join("powershell.exe")
}

#[cfg(windows)]
fn windows_powershell_path() -> std::path::PathBuf {
    let root = std::env::var_os("SystemRoot")
        .filter(|value| !value.is_empty())
        .or_else(|| std::env::var_os("WINDIR").filter(|value| !value.is_empty()));
    resolve_powershell_path(root.as_deref())
}

#[cfg(windows)]
static WIFI_CACHE: Mutex<Option<WifiCacheEntry>> = Mutex::new(None);

#[cfg(windows)]
fn probe_wifi_windows() -> Option<bool> {
    use std::os::windows::process::CommandExt;
    use std::process::Command;
    let command = "$r=Find-NetRoute -RemoteIPAddress 1.1.1.1 -ErrorAction Stop | Where-Object { $_.InterfaceIndex } | Select-Object -First 1; $a=Get-NetAdapter -IncludeHidden -ErrorAction Stop | Where-Object { $_.ifIndex -eq $r.InterfaceIndex } | Select-Object -First 1; if ([int]$a.NdisPhysicalMedium -in 1,9) { 'wifi' }";
    let mut cmd = Command::new(windows_powershell_path());
    cmd.args(["-NoProfile", "-NonInteractive", "-Command", command])
        .creation_flags(CREATE_NO_WINDOW);
    let stdout = run_probe_stdout(&mut cmd, PROBE_TIMEOUT)?;
    Some(stdout.trim() == "wifi")
}

#[cfg(windows)]
pub(crate) fn uses_wifi() -> bool {
    cached_uses_wifi(&WIFI_CACHE, Instant::now(), WIFI_CACHE_TTL, probe_wifi_windows)
}

#[cfg(any(not(any(target_os = "macos", windows)), test))]
fn linux_default_wifi_iface(routes: &str) -> Option<&str> {
    routes
        .lines()
        .filter_map(|line| {
            let fields: Vec<_> = line.split_whitespace().collect();
            let dest = *fields.get(1)?;
            let flags = u32::from_str_radix(fields.get(3)?, 16).ok()?;
            let metric = fields.get(6)?.parse::<u32>().ok()?;
            let mask = *fields.get(7)?;
            (dest == "00000000" && mask == "00000000" && (flags & 0x1) != 0)
                .then_some((metric, *fields.first()?))
        })
        .min_by_key(|(metric, _)| *metric)
        .map(|(_, name)| name)
}

#[cfg(not(any(target_os = "macos", windows)))]
pub(crate) fn uses_wifi() -> bool {
    let Ok(routes) = std::fs::read_to_string("/proc/net/route") else {
        return false;
    };
    linux_default_wifi_iface(&routes).is_some_and(|name| {
        std::path::Path::new("/sys/class/net")
            .join(name)
            .join("wireless")
            .exists()
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn 检查预加载时的实际出口() {
        let ports = "Hardware Port: Ethernet\nDevice: en0\n\nHardware Port: Wi-Fi\nDevice: en1\n";
        assert!(wifi_route(" interface: en1\n", ports));
        assert!(!wifi_route(" interface: en0\n", ports));
        assert!(!wifi_route(" interface: utun3\n", ports));
        assert!(!wifi_route("", ports));
        assert!(!Policy::Off.allows(|| panic!("关闭时无需检查网络")));
        assert!(Policy::Always.allows(|| panic!("所有网络均可预取")));
        assert!(!Policy::Wifi.allows(|| false));
        assert!(Policy::Wifi.allows(|| true));
        let routes = "Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask\tMTU\tWindow\tIRTT\n\
            eth0\t00000000\t0101A8C0\t0002\t0\t0\t10\t00000000\t0\t0\t0\n\
            eth1\t00000000\t0101A8C0\t0003\t0\t0\t20\tFFFFFF00\t0\t0\t0\n\
            wlan0\t00000000\t0101A8C0\t0003\t0\t0\t100\t00000000\t0\t0\t0\n";
        assert_eq!(linux_default_wifi_iface(routes), Some("wlan0"));
    }

    #[test]
    fn wifi_cache_命中与过期与失败回退() {
        let ttl = WIFI_CACHE_TTL;
        assert_eq!(ttl, Duration::from_secs(30));
        let t0 = Instant::now();

        assert!(should_refresh_cache(None, t0, ttl));
        assert!(!should_refresh_cache(Some((t0, true)), t0, ttl));
        assert!(!should_refresh_cache(
            Some((t0, true)),
            t0 + Duration::from_secs(29),
            ttl
        ));
        assert!(should_refresh_cache(
            Some((t0, true)),
            t0 + Duration::from_secs(30),
            ttl
        ));
        assert!(should_refresh_cache(
            Some((t0, false)),
            t0 + Duration::from_secs(45),
            ttl
        ));
        // 若传入时间早于记录时间，按未过期处理而不下溢 panic。
        assert!(!should_refresh_cache(
            Some((t0 + Duration::from_secs(5), true)),
            t0,
            ttl
        ));

        let cache = Mutex::new(None);
        let mut calls = 0u32;
        let run = |now: Instant, outcome: Option<bool>, calls: &mut u32| {
            cached_uses_wifi(&cache, now, ttl, || {
                *calls += 1;
                outcome
            })
        };

        // 冷启动触发探测并缓存结果。
        assert!(run(t0, Some(true), &mut calls));
        assert_eq!(calls, 1);

        // TTL 内命中缓存，不重复探测。
        assert!(run(t0 + Duration::from_secs(29), Some(false), &mut calls));
        assert_eq!(calls, 1);

        // 达到 TTL 后重新探测并更新缓存。
        assert!(!run(t0 + Duration::from_secs(30), Some(false), &mut calls));
        assert_eq!(calls, 2);

        // 更新后仍在 TTL 内，继续命中缓存。
        assert!(!run(t0 + Duration::from_secs(59), Some(true), &mut calls));
        assert_eq!(calls, 2);

        // 过期后探测失败：保守回退为 false 并写入缓存，避免故障时每次预加载都重拉进程。
        assert!(run(t0 + Duration::from_secs(60), Some(true), &mut calls));
        assert_eq!(calls, 3);
        assert!(!run(t0 + Duration::from_secs(90), None, &mut calls));
        assert_eq!(calls, 4);
        assert!(!run(t0 + Duration::from_secs(100), Some(true), &mut calls));
        assert_eq!(calls, 4);

        // 冷启动直接失败也回退为 false 并遵守 TTL。
        let cold_fail = Mutex::new(None);
        let mut fail_calls = 0u32;
        assert!(!cached_uses_wifi(&cold_fail, t0, ttl, || {
            fail_calls += 1;
            None
        }));
        assert!(!cached_uses_wifi(
            &cold_fail,
            t0 + Duration::from_secs(10),
            ttl,
            || {
                fail_calls += 1;
                Some(true)
            }
        ));
        assert_eq!(fail_calls, 1);

        // 互斥锁中毒后仍能恢复，不会连带 panic。
        let poisoned = std::sync::Arc::new(Mutex::new(Some((t0, true))));
        let clone = poisoned.clone();
        let _ = std::thread::spawn(move || {
            let _guard = clone.lock().unwrap();
            panic!("simulate panic while holding lock");
        })
        .join();
        assert!(poisoned.is_poisoned());
        let mut poisoned_calls = 0u32;
        assert!(cached_uses_wifi(
            &poisoned,
            t0 + Duration::from_secs(5),
            ttl,
            || {
                poisoned_calls += 1;
                Some(false)
            }
        ));
        assert_eq!(poisoned_calls, 0);
    }

    #[test]
    fn 探测期间释放缓存锁并固定解析_powershell_路径() {
        let t0 = Instant::now();
        let cache = Mutex::new(None);
        let mut lock_free = false;
        assert!(cached_uses_wifi(&cache, t0, WIFI_CACHE_TTL, || {
            lock_free = cache.try_lock().is_ok();
            Some(true)
        }));
        assert!(lock_free, "probe 执行期间 WIFI_CACHE 锁必须已释放");

        let suffix = std::path::Path::new("System32")
            .join("WindowsPowerShell")
            .join("v1.0")
            .join("powershell.exe");
        let custom = resolve_powershell_path(Some(std::ffi::OsStr::new(r"D:\WinRoot")));
        assert!(custom.starts_with(r"D:\WinRoot"));
        assert!(custom.ends_with(&suffix));
        let fallback = resolve_powershell_path(None);
        assert!(fallback.starts_with(r"C:\Windows"));
        assert!(fallback.ends_with(&suffix));
        let empty = resolve_powershell_path(Some(std::ffi::OsStr::new("")));
        assert!(empty.starts_with(r"C:\Windows"));
        assert!(empty.ends_with(&suffix));
    }

    #[cfg(unix)]
    #[test]
    fn 子进程探测超时后强制结束() {
        let mut quick = std::process::Command::new("/bin/echo");
        quick.arg("wifi");
        assert_eq!(
            run_probe_stdout(&mut quick, Duration::from_secs(2)).as_deref(),
            Some("wifi\n")
        );

        let started = Instant::now();
        let mut hung = std::process::Command::new("/bin/sleep");
        hung.arg("5");
        assert!(run_probe_stdout(&mut hung, Duration::from_millis(120)).is_none());
        assert!(
            started.elapsed() < Duration::from_secs(2),
            "超时未及时终止子进程：{:?}",
            started.elapsed()
        );
    }
}
