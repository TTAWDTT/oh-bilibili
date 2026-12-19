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

#[cfg(target_os = "macos")]
pub(crate) fn uses_wifi() -> bool {
    use std::process::Command;
    let route = Command::new("/sbin/route")
        .args(["-n", "get", "1.1.1.1"])
        .output();
    let ports = Command::new("/usr/sbin/networksetup")
        .arg("-listallhardwareports")
        .output();
    let (Ok(route), Ok(ports)) = (route, ports) else {
        return false;
    };
    wifi_route(
        &String::from_utf8_lossy(&route.stdout),
        &String::from_utf8_lossy(&ports.stdout),
    )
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

#[cfg(windows)]
pub(crate) fn uses_wifi() -> bool {
    use std::os::windows::process::CommandExt;
    use std::process::Command;
    let command = "$r=Find-NetRoute -RemoteIPAddress 1.1.1.1 -ErrorAction Stop | Where-Object { $_.InterfaceIndex } | Select-Object -First 1; $a=Get-NetAdapter -IncludeHidden -ErrorAction Stop | Where-Object { $_.ifIndex -eq $r.InterfaceIndex } | Select-Object -First 1; if ([int]$a.NdisPhysicalMedium -in 1,9) { 'wifi' }";
    Command::new("powershell.exe")
        .args(["-NoProfile", "-NonInteractive", "-Command", command])
        .creation_flags(0x08000000)
        .output()
        .is_ok_and(|out| {
            out.status.success() && String::from_utf8_lossy(&out.stdout).trim() == "wifi"
        })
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
}
