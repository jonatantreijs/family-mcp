//! `login` for Swedish InfoMentor: the shared browser login (rust/browser-login) on the Hub parent
//! app. Swedish accounts sign in with BankID through the municipality, so the user signs in in a
//! temporary Chrome window and only the InfoMentor cookies leave it. Blocks; the CLI calls it from
//! `spawn_blocking`.

use std::io::Write;
use std::time::Duration;

use browser_login::{Error, Signals, Site};
use serde_json::Value;
use url::Url;

use crate::error::{Fail, Result};
use crate::jar::Jar;
use crate::js;
use crate::session::{SavedSession, capture};

const HUB_HOST: &str = "hub.infomentor.se";

const SSO_HOST: &str = "sso.infomentor.se";

/// Swedish Hub sets no `.ASPXAUTH` cookie. Sign-in leaves the SSO session cookie on
/// `sso.infomentor.se` and Hub's own `IMHome` cookie, set by its login callback.
const SSO_COOKIE: &str = "InfomentorSSO";
const HUB_COOKIE: &str = "IMHome";

struct Hub;

fn is_infomentor_se(domain: &str) -> bool {
    let domain = domain.strip_prefix('.').unwrap_or(domain);
    domain == "infomentor.se" || domain.ends_with(".infomentor.se")
}

impl Site for Hub {
    type Session = SavedSession;
    const PROFILE_PREFIX: &'static str = "infomentor-login-";
    /// Hub sends a signed-out visitor to the sign-in page, where the municipality and BankID are
    /// chosen.
    const START_URL: &'static str = "https://hub.infomentor.se/";
    const FOLLOW_TAB: bool = true;

    /// The parent app itself, not one of its sign-in pages.
    fn is_tab(&self, url: &str) -> bool {
        Url::parse(url).is_ok_and(|url| {
            url.scheme() == "https"
                && url.host_str() == Some(HUB_HOST)
                && url.port().is_none()
                && !url.path().to_ascii_lowercase().contains("/authentication/")
        })
    }

    fn cookie_urls(&self) -> Value {
        serde_json::json!([
            "https://hub.infomentor.se/",
            "https://infomentor.se/",
            "https://sso.infomentor.se/"
        ])
    }

    /// The browser also holds the municipality's and BankID's cookies; only infomentor.se cookies
    /// leave it, and only once both the SSO and the Hub sign-in cookies are set.
    fn session(&self, result: &Value) -> Option<SavedSession> {
        let cookies = result.get("cookies")?.as_array()?;
        let kept: Vec<&Value> = cookies
            .iter()
            .filter(|cookie| {
                cookie
                    .get("domain")
                    .and_then(Value::as_str)
                    .is_some_and(is_infomentor_se)
                    && cookie
                        .get("value")
                        .and_then(Value::as_str)
                        .is_some_and(|value| !value.is_empty())
            })
            .collect();
        let has = |name: &str, host: &str| {
            kept.iter().any(|cookie| {
                cookie.get("name").and_then(Value::as_str) == Some(name)
                    && cookie
                        .get("domain")
                        .and_then(Value::as_str)
                        .is_some_and(|domain| domain.strip_prefix('.').unwrap_or(domain) == host)
            })
        };
        let signed_in = has(SSO_COOKIE, SSO_HOST) && has(HUB_COOKIE, HUB_HOST);

        if !signed_in {
            return None;
        }
        let mut jar = Jar::default();

        for cookie in kept {
            let (header, url) = set_cookie(cookie)?;
            jar.set(&header, &url);
        }
        capture(&jar).ok()
    }

    fn launching(&self) {
        let _ = writeln!(
            std::io::stderr(),
            "A browser window is opening. Choose your municipality and sign in to InfoMentor with BankID there; the window closes by itself when you are done."
        );
    }
}

/// A Chrome `Network.getCookies` cookie as the `Set-Cookie` header and request URL that would
/// have stored it, so the jar applies its own domain, path and expiry rules.
fn set_cookie(cookie: &Value) -> Option<(String, Url)> {
    let text = |key: &str| cookie.get(key).and_then(Value::as_str);
    let flag = |key: &str| cookie.get(key).and_then(Value::as_bool).unwrap_or(false);
    let (name, value, domain) = (text("name")?, text("value")?, text("domain")?);
    let path = text("path")
        .filter(|path| path.starts_with('/'))
        .unwrap_or("/");
    let host = domain.strip_prefix('.').unwrap_or(domain);
    let url = Url::parse(&format!("https://{host}{path}")).ok()?;
    let mut header = format!("{name}={value}; Path={path}");

    if domain.starts_with('.') {
        header.push_str(&format!("; Domain={host}"));
    }

    if let Some(expires) = cookie
        .get("expires")
        .and_then(Value::as_f64)
        .filter(|_| !flag("session"))
    {
        let seconds = (expires - js::now_ms() / 1000.0).floor();

        if seconds <= 0.0 {
            return None;
        }
        header.push_str(&format!("; Max-Age={seconds}"));
    }

    if flag("secure") {
        header.push_str("; Secure");
    }

    if flag("httpOnly") {
        header.push_str("; HttpOnly");
    }

    if let Some(same_site) = text("sameSite") {
        header.push_str(&format!("; SameSite={same_site}"));
    }
    Some((header, url))
}

pub const CANCELLED: Fail = Fail::config("InfoMentor login cancelled.");

fn message(error: Error) -> Fail {
    Fail::config(match error {
        Error::Cancelled => return CANCELLED,
        Error::NoBrowser => {
            "BankID sign-in needs Google Chrome, Chromium, Brave or Edge, and none was found. Install one, or give its executable in INFOMENTOR_BROWSER."
        }
        Error::NoPipe => {
            "Could not open a private Chrome debugging pipe. Select Google Chrome or Chromium with INFOMENTOR_BROWSER, or use login --import."
        }
        Error::Closed => {
            "The browser was closed before InfoMentor sign-in finished. Nothing was saved."
        }
        Error::TimedOut => {
            "InfoMentor sign-in was not finished in time, and nothing was saved. Run the command again."
        }
        Error::StillRunning => {
            "A browser process may still be running; its temporary profile was removed."
        }
        Error::ProfileNotRemoved => "Could not remove the temporary browser profile.",
        Error::Unknown => return Fail::Unknown,
    })
}

/// Open a temporary browser on Hub, wait until the signed-in parent app shows with its
/// authentication cookie, and return the InfoMentor cookies as a session to verify and save.
pub fn login_in_browser(
    signals: &Signals,
    browser: Option<&str>,
    timeout: Duration,
) -> Result<SavedSession> {
    browser_login::login_in_browser(&Hub, signals, browser, timeout, false).map_err(message)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn only_the_signed_in_hub_proves_sign_in() {
        for (url, expected) in [
            ("https://hub.infomentor.se/", true),
            ("https://hub.infomentor.se/#/communication", true),
            (
                "https://hub.infomentor.se/Authentication/Authentication/Login",
                false,
            ),
            ("https://infomentor.se/swedish/production/mentor/", false),
            ("http://hub.infomentor.se/", false),
            ("https://hub.infomentor.se:444/", false),
            ("https://hub.infomentor.se.evil/", false),
        ] {
            assert_eq!(Hub.is_tab(url), expected, "{url}");
        }
    }

    #[test]
    fn sessions_need_the_sso_and_hub_cookies_and_keep_only_infomentor_cookies() {
        let future = js::now_ms() / 1000.0 + 3600.0;
        let sso = json!({"name": "InfomentorSSO", "value": "s", "domain": "sso.infomentor.se", "path": "/", "secure": true, "httpOnly": true, "session": true});
        let hub = json!({"name": "IMHome", "value": "h", "domain": "hub.infomentor.se", "path": "/", "expires": future, "secure": true, "httpOnly": true});
        let session_id = json!({"name": "ASP.NET_SessionId", "value": "i", "domain": "hub.infomentor.se", "path": "/", "session": true});
        let empty_sso = json!({"name": "InfomentorSSO", "value": "", "domain": "sso.infomentor.se", "path": "/", "session": true});
        let foreign_hub = json!({"name": "IMHome", "value": "h", "domain": "infomentor.se", "path": "/", "session": true});

        for incomplete in [
            json!({"cookies": [session_id.clone()]}),
            json!({"cookies": [hub.clone(), session_id.clone()]}),
            json!({"cookies": [sso.clone(), session_id.clone()]}),
            json!({"cookies": [empty_sso, hub.clone()]}),
            json!({"cookies": [sso.clone(), foreign_hub]}),
        ] {
            assert!(Hub.session(&incomplete).is_none(), "{incomplete}");
        }

        let signed_in = json!({"cookies": [
            sso,
            hub,
            session_id,
            {"name": "Im1_Ck_LastUsedIdp", "value": "l", "domain": "infomentor.se", "path": "/", "expires": future, "sameSite": "Lax"},
            {"name": "bankid", "value": "x", "domain": "idp.kommun.se", "path": "/", "session": true},
            {"name": "evil", "value": "x", "domain": "infomentor.se.evil", "path": "/", "session": true},
        ]});
        let session = Hub.session(&signed_in).expect("signed in");
        let mut keys: Vec<&str> = session
            .cookies
            .iter()
            .filter_map(|cookie| cookie.get("key").and_then(Value::as_str))
            .collect();
        keys.sort_unstable();
        assert_eq!(
            keys,
            [
                "ASP.NET_SessionId",
                "IMHome",
                "Im1_Ck_LastUsedIdp",
                "InfomentorSSO"
            ]
        );
    }

    #[test]
    fn expired_cookies_are_dropped() {
        let past = js::now_ms() / 1000.0 - 10.0;
        let cookie = json!({"name": "old", "value": "v", "domain": "hub.infomentor.se", "path": "/", "expires": past});
        assert!(set_cookie(&cookie).is_none());
    }
}
