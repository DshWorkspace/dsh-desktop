//! 标签身份在进程中不复用，确保异步创建、导航和标题回调只能命中原来的页。
use crate::endpoint;
use serde::{Deserialize, Serialize};
use url::Url;

#[derive(Clone, Serialize)]
pub struct Tab {
    pub id: u32,
    pub title: String,
    pub dark: Option<bool>,
    pub brand: Option<String>,
    pub loading: bool,
    pub error: Option<String>,
    #[serde(rename = "mode", serialize_with = "mode")]
    pub entry: Url,
}

/// 本地标签栏只需要模式。路径和导航凭据均不作为标签元信息发送。
fn mode<S: serde::Serializer>(entry: &Url, serializer: S) -> Result<S::Ok, S::Error> {
    entry
        .query_pairs()
        .find(|(key, _)| key == "mode")
        .map(|(_, value)| value)
        .serialize(serializer)
}

#[derive(Default, Clone, Serialize)]
pub struct Tabs {
    pub items: Vec<Tab>,
    pub active: Option<u32>,
    #[serde(skip)]
    next: u32,
}

#[derive(Deserialize, PartialEq, Debug)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum Action {
    New,
    Select { id: u32 },
    Close { id: u32 },
    CloseCurrent,
    Move { id: u32, index: usize },
    Next,
    Previous,
    Number { digit: usize },
    Refresh {
        #[serde(default)]
        id: Option<u32>,
        #[serde(default)]
        force: bool,
    },
    Manage,
    Clear,
    Exit,
    Focus,
    Appearance,
}

impl Tabs {
    pub fn open(&mut self, target: &Url) -> u32 {
        self.next += 1;
        let id = self.next;
        let entry = endpoint::home(target);
        let tab = Tab {
            id,
            title: String::new(),
            loading: true,
            dark: None,
            brand: None,
            error: None,
            entry,
        };
        self.items.push(tab);
        self.active = Some(id);
        id
    }

    /// 保持失败标签的位置与当前选中状态，给新控件分配新编号，旧控件的迟到通知会被丢弃。
    pub fn replace(&mut self, id: u32, target: &Url) -> Option<u32> {
        let index = self.index(id)?;
        let active = self.active;
        self.items.remove(index);
        let next = self.open(target);
        self.reorder(next, index);
        if active != Some(id) {
            self.active = active;
        }
        Some(next)
    }

    pub fn get(&self, id: u32) -> Option<&Tab> {
        self.items.iter().find(|t| t.id == id)
    }

    pub fn get_mut(&mut self, id: u32) -> Option<&mut Tab> {
        self.items.iter_mut().find(|t| t.id == id)
    }

    pub fn current(&self) -> Option<&Tab> {
        self.items.iter().find(|t| Some(t.id) == self.active)
    }

    pub fn remove(&mut self, id: u32) {
        if let Some(index) = self.index(id) {
            self.items.remove(index);
            if self.active == Some(id) {
                self.active = self
                    .items
                    .get(index)
                    .or_else(|| self.items.last())
                    .map(|t| t.id);
            }
        }
    }

    /// 换服务后旧页可能仍有已排队的回调，保留单调递增的编号。
    pub fn drain(&mut self) -> Vec<Tab> {
        self.active = None;
        std::mem::take(&mut self.items)
    }

    fn index(&self, id: u32) -> Option<usize> {
        self.items.iter().position(|t| t.id == id)
    }

    pub fn reorder(&mut self, id: u32, index: usize) {
        if index < self.items.len()
            && let Some(from) = self.index(id)
        {
            let tab = self.items.remove(from);
            self.items.insert(index, tab);
        }
    }

    pub fn select(&mut self, action: Action) {
        let Some(current) = self.active.and_then(|id| self.index(id)) else {
            return;
        };
        let len = self.items.len();
        let index = match action {
            Action::Next => (current + 1) % len,
            Action::Previous => (current + len - 1) % len,
            Action::Number { digit: 9 } => len - 1,
            Action::Number { digit: n @ 1..=8 } => n - 1,
            Action::Select { id } => match self.index(id) {
                Some(index) => index,
                None => return,
            },
            _ => return,
        };
        if let Some(tab) = self.items.get(index) {
            self.active = Some(tab.id);
        }
    }
}

/// 保留 Ctrl+Shift+T、Ctrl+Shift+W 等其他组合给网页，AltGr 也不能触发桌面操作。
pub fn shortcut(key: u32, ctrl: bool, shift: bool, alt: bool) -> Option<Action> {
    if alt {
        return None;
    }
    match (key, ctrl, shift) {
        (0x74, false, false) => Some(Action::Refresh {
            id: None,
            force: false,
        }),
        (0x74, true, false) | (0x74, false, true) => Some(Action::Refresh {
            id: None,
            force: true,
        }),
        (0x52, true, false) => Some(Action::Refresh {
            id: None,
            force: false,
        }),
        (0x52, true, true) => Some(Action::Refresh {
            id: None,
            force: true,
        }),
        (0x09, true, false) => Some(Action::Next),
        (0x09, true, true) => Some(Action::Previous),
        (0x54, true, false) => Some(Action::New),
        (0x57, true, false) => Some(Action::CloseCurrent),
        (0x31..=0x39, true, false) => Some(Action::Number {
            digit: (key - 0x30) as usize,
        }),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pages_can_share_a_mode_without_sharing_identity() {
        let url = Url::parse("https://example.org/base/?mode=codex&token=secret#login").unwrap();
        let mut tabs = Tabs::default();
        let a = tabs.open(&url);
        let b = tabs.open(&url);
        assert_ne!(a, b);
        assert_eq!(
            tabs.current().unwrap().entry.as_str(),
            "https://example.org/base/?mode=codex"
        );
        assert!(!serde_json::to_string(&tabs).unwrap().contains("secret"));
        tabs.get_mut(a).unwrap().entry =
            Url::parse("https://example.org/base/?mode=aggregate").unwrap();
        let snapshot = serde_json::to_value(&tabs).unwrap();
        assert_eq!(snapshot["items"][0]["mode"], "aggregate");
        assert_eq!(snapshot["items"][1]["mode"], "codex");
        assert_eq!(tabs.active, Some(b));
        tabs.drain();
        let c = tabs.open(&url);
        assert!(tabs.get_mut(a).is_none() && tabs.get_mut(b).is_none());
        assert!(c > b);
    }

    #[test]
    fn close_and_reorder_preserve_the_active_page() {
        let url = Url::parse(endpoint::DEFAULT).unwrap();
        let mut t = Tabs::default();
        let [a, b, c, d] = [(); 4].map(|_| t.open(&url));
        t.reorder(d, 1);
        assert_eq!(t.active, Some(d));
        t.remove(a);
        assert_eq!(t.active, Some(d));
        t.remove(d);
        assert_eq!(t.active, Some(b));
        t.select(Action::Number { digit: 9 });
        assert_eq!(t.active, Some(c));
        t.remove(c);
        assert_eq!(t.active, Some(b));
        t.remove(b);
        assert!(t.active.is_none());
    }

    #[test]
    fn retry_keeps_position_without_accepting_stale_callbacks() {
        let url = Url::parse(endpoint::DEFAULT).unwrap();
        let mut tabs = Tabs::default();
        let [a, b, c] = [(); 3].map(|_| tabs.open(&url));
        tabs.select(Action::Select { id: b });
        let next = tabs.replace(b, &url).unwrap();
        assert_ne!(b, next);
        assert!(tabs.get_mut(b).is_none());
        assert_eq!(tabs.active, Some(next));
        assert_eq!(
            tabs.items.iter().map(|t| t.id).collect::<Vec<_>>(),
            [a, next, c]
        );
        // 重试后台失败页不能抢走当前活动标签。
        let next_a = tabs.replace(a, &url).unwrap();
        assert_ne!(a, next_a);
        assert_eq!(tabs.active, Some(next));
        assert_eq!(
            tabs.items.iter().map(|t| t.id).collect::<Vec<_>>(),
            [next_a, next, c]
        );
    }

    #[test]
    fn shortcuts_follow_visual_order_and_wrap() {
        let url = Url::parse(endpoint::DEFAULT).unwrap();
        let mut t = Tabs::default();
        let ids = [(); 10].map(|_| t.open(&url));
        t.reorder(ids[9], 0);
        for (key, shift, index) in [
            (9, true, 8),
            (9, false, 9),
            (0x38, false, 6),
            (0x39, false, 8),
            (0x31, false, 9),
        ] {
            t.select(shortcut(key, true, shift, false).unwrap());
            assert_eq!(t.active, Some(ids[index]));
        }
        assert_eq!(
            shortcut(0x57, true, false, false),
            Some(Action::CloseCurrent)
        );
        assert_eq!(shortcut(0x54, true, false, false), Some(Action::New));
        assert_eq!(shortcut(0x54, true, true, false), None);
        assert_eq!(shortcut(0x57, true, false, true), None);
        assert_eq!(shortcut(9, false, true, false), None);
        assert_eq!(
            shortcut(0x74, false, false, false),
            Some(Action::Refresh {
                id: None,
                force: false
            })
        );
        assert_eq!(
            shortcut(0x74, true, false, false),
            Some(Action::Refresh {
                id: None,
                force: true
            })
        );
        assert_eq!(
            shortcut(0x74, false, true, false),
            Some(Action::Refresh {
                id: None,
                force: true
            })
        );
        assert_eq!(
            shortcut(0x52, true, false, false),
            Some(Action::Refresh {
                id: None,
                force: false
            })
        );
        assert_eq!(
            shortcut(0x52, true, true, false),
            Some(Action::Refresh {
                id: None,
                force: true
            })
        );
        assert_eq!(shortcut(0x74, false, false, true), None);
        assert_eq!(shortcut(0x52, false, false, false), None);
        assert_eq!(shortcut(0x52, true, false, true), None);
        assert_eq!(
            serde_json::from_str::<Action>(r#"{"type":"refresh"}"#).unwrap(),
            Action::Refresh {
                id: None,
                force: false
            }
        );
        assert_eq!(
            serde_json::from_str::<Action>(r#"{"type":"refresh","id":3,"force":true}"#).unwrap(),
            Action::Refresh {
                id: Some(3),
                force: true
            }
        );
    }
}
