use serde::Serialize;
use url::{Host, Url};

pub const DEFAULT: &str = "http://127.0.0.1:3080/";
pub const INVALID: &str = "请输入有效的 DSH Web 地址或连接链接。";

/// 仅供连接页预览，不回传链接中的临时登录信息。
#[derive(Serialize)]
pub struct Destination {
    pub origin: String,
    pub insecure: bool,
}

pub fn destination(url: &Url) -> Destination {
    let local = match url.host() {
        Some(Host::Domain(name)) => name.eq_ignore_ascii_case("localhost"),
        Some(Host::Ipv4(ip)) => ip.is_loopback(),
        Some(Host::Ipv6(ip)) => ip.is_loopback(),
        None => false,
    };
    Destination {
        origin: url.origin().ascii_serialization(),
        insecure: url.scheme() == "http" && !local,
    }
}

pub fn web_url(url: &Url) -> bool {
    matches!(url.scheme(), "http" | "https")
        && !matches!(
            url.host_str(),
            None | Some("tauri.localhost" | "ipc.localhost")
        )
        && url.username().is_empty()
        && url.password().is_none()
        && url.port() != Some(0)
}

/// 手输主机和端口时沿用 Android 的 HTTP 简写。网页导航不使用此补全规则。
pub fn parse(input: &str) -> Result<Url, &'static str> {
    let text = input.trim();
    let authority = text.split(['/', '?', '#']).next().unwrap_or_default();
    if authority.is_empty() || text.contains(['\\', '\n', '\r', '\t']) {
        return Err(INVALID);
    }
    let parsed = if let Some((_, rest)) = text
        .split_once("://")
        .filter(|(prefix, _)| !prefix.contains(['/', '?', '#']))
    {
        if rest.starts_with('/') {
            return Err(INVALID);
        }
        Url::parse(text)
    } else {
        let port = authority
            .rsplit_once(':')
            .is_some_and(|(_, p)| p.parse::<u16>().is_ok());
        let scheme = if port { "http" } else { "https" };
        Url::parse(&format!("{scheme}://{text}"))
    };
    parsed.ok().filter(web_url).ok_or(INVALID)
}

/// 仅记录入口本身，丢弃查询令牌、邀请片段和页面内部的临时跳转。
pub fn home(target: &Url) -> Url {
    let mode = target.query_pairs().find(|(name, value)| {
        name == "mode"
            && !value.is_empty()
            && value
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"-_.:+".contains(&b))
    });
    let mut saved = target.clone();
    saved.set_fragment(None);
    saved.set_query(None);
    if let Some((_, value)) = mode {
        saved.query_pairs_mut().append_pair("mode", &value);
    }
    saved
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn invitations_are_one_time_only() {
        let target =
            parse(" https://example.org/proxy/?token=login&mode=acp%3Aagy&other=1#qr-login ")
                .unwrap();
        assert_eq!(target.fragment(), Some("qr-login"));
        let saved = home(&target);
        assert_eq!(saved.as_str(), "https://example.org/proxy/?mode=acp%3Aagy");
        assert_eq!(home(&saved), saved);
        assert_eq!(
            home(&parse("localhost:3080/?mode=a%26token%3Db").unwrap()).as_str(),
            "http://localhost:3080/"
        );
    }

    #[test]
    fn only_remote_http_needs_consent() {
        for input in [
            DEFAULT,
            "localhost:80",
            "[::1]:8080",
            "https://dsh.example",
            "dsh.example/path",
        ] {
            assert!(!destination(&parse(input).unwrap()).insecure);
        }
        let lan = parse("192.168.1.2:3080/a?mode=aggregate").unwrap();
        assert!(destination(&lan).insecure);
        assert_eq!(destination(&lan).origin, "http://192.168.1.2:3080");
        assert!(destination(&parse("http://localhost.example").unwrap()).insecure);
    }

    #[test]
    fn rejects_non_web_and_private_schemes() {
        for value in [
            "",
            "/path",
            "javascript:alert(0)",
            "file:///etc",
            "http:///a",
            "https://user:pw@host/",
            "http://a:0",
            "https://ipc.localhost",
            "http://tauri.localhost",
            "https://a\\b",
            "host:99999",
            "data:text/html,hello",
        ] {
            assert!(parse(value).is_err(), "{value}");
        }
    }
}
