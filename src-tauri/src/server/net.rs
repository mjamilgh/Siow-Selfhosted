use std::net::IpAddr;

use super::models::LanAddress;

fn is_cgnat_or_tailscale(ip: &std::net::Ipv4Addr) -> bool {
    let o = ip.octets();
    // 100.64.0.0/10 (Tailscale uses addresses from this range)
    o[0] == 100 && (o[1] & 0b1100_0000) == 64
}

/// Returns address suggestions for the host screen. When the server binds to
/// 0.0.0.0 all non-loopback IPv4 interfaces are listed; when it binds to a
/// specific address only that address is returned.
pub fn lan_addresses(port: u16, tls: bool, bind_addr: &str) -> Vec<LanAddress> {
    let scheme = if tls { "https" } else { "http" };
    let bind_ip: Option<IpAddr> = bind_addr.parse().ok();
    let mut out: Vec<LanAddress> = Vec::new();
    let mut seen = std::collections::HashSet::new();

    let specific: Option<std::net::Ipv4Addr> = match bind_ip {
        Some(IpAddr::V4(v4)) if !v4.is_unspecified() => {
            if v4.is_loopback() {
                return out;
            }
            Some(v4)
        }
        Some(IpAddr::V6(v6)) if v6.is_loopback() => return out,
        _ => None,
    };

    if let Some(ip) = specific {
        out.push(LanAddress {
            interface: "configured".into(),
            kind: "lan".into(),
            ip: ip.to_string(),
            url: format!("{scheme}://{ip}:{port}"),
        });
        return out;
    }

    if let Ok(ifaces) = if_addrs::get_if_addrs() {
        for iface in ifaces {
            if let if_addrs::IfAddr::V4(v4) = iface.addr {
                let ip = v4.ip;
                if ip.is_loopback() || ip.is_link_local() || ip.is_unspecified() || ip.is_multicast() {
                    continue;
                }
                if !seen.insert(ip) {
                    continue;
                }
                let iface_name = iface.name.clone();
                let kind = if iface_name.to_ascii_lowercase().contains("tailscale") || is_cgnat_or_tailscale(&ip) {
                    "tailscale"
                } else if ip.is_private() {
                    "lan"
                } else {
                    "other"
                };
                out.push(LanAddress {
                    interface: iface_name,
                    kind: kind.into(),
                    ip: ip.to_string(),
                    url: format!("{scheme}://{ip}:{port}"),
                });
            }
        }
    }
    out.sort_by_key(|a| match a.kind.as_str() {
        "lan" => 0,
        "tailscale" => 1,
        _ => 2,
    });
    out
}
