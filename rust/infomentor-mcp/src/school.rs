//! The Hub apps the TypeScript server never read: calendar events, school news and the learning
//! log, plus reads across every registered child. Calendar, learning log and messages depend on
//! the selected child, so a read for all children selects each in turn and then selects the
//! original child again, also after a failure. School text is untrusted content.

use serde_json::{Map, Value, json};

use crate::error::{Code, Fail, Result};
use crate::html::{decode_text, plain_text};
use crate::http::{Http, Pupil};
use crate::session::{parent_url, trusted_url};
use crate::shapes::{self, Feed};
use crate::signal::Signal;

/// Run `read` once per registered child, each time with that child selected, then select the
/// originally selected child again. A failed read still restores; a failed restore is reported
/// when the reads themselves succeeded.
pub fn each_child<T>(
    http: &mut Http,
    signal: &Signal,
    mut read: impl FnMut(&mut Http, &Pupil) -> Result<T>,
) -> Result<Vec<(Pupil, T)>> {
    let parent = http.read_parent(signal, None)?;
    let original = parent
        .pupils
        .iter()
        .find(|pupil| pupil.selected)
        .map(|pupil| pupil.id.clone());
    let mut results = Vec::new();
    let mut failure = None;

    for pupil in &parent.pupils {
        match http
            .read_parent(signal, Some(&pupil.id))
            .and_then(|_| read(http, pupil))
        {
            Ok(value) => results.push((pupil.clone(), value)),
            Err(fail) => {
                failure = Some(fail);
                break;
            }
        }
    }

    let restored = match &original {
        Some(original) if parent.pupils.len() > 1 => {
            http.read_parent(signal, Some(original)).map(|_| ())
        }
        _ => Ok(()),
    };
    match (failure, restored) {
        (Some(fail), _) => Err(fail),
        (None, Err(fail)) => Err(fail.rewrap(
            "InfoMentor could not select the original child again. Check infomentor_get_overview before continuing.",
        )),
        (None, Ok(())) => Ok(results),
    }
}

fn text(value: &Value, key: &str) -> String {
    value[key].as_str().unwrap_or_default().to_owned()
}

/// A school link made absolute on the parent app; `None` for anything else.
fn absolute(link: &str) -> Option<String> {
    let url = url::Url::parse(parent_url()).ok()?.join(link).ok()?;
    trusted_url(url.as_str()).ok().map(String::from)
}

/// Attachments as `{title, url}`, whatever InfoMentor names the fields.
fn attachments(value: Option<&Value>) -> Vec<Value> {
    value
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|item| {
            let title = ["title", "fileName", "name", "displayName"]
                .iter()
                .find_map(|key| item[*key].as_str())
                .unwrap_or_default();
            let url = ["url", "downloadUrl", "href", "link"]
                .iter()
                .find_map(|key| item[*key].as_str())
                .and_then(absolute);
            (!title.is_empty() || url.is_some()).then(|| json!({"title": title, "url": url}))
        })
        .collect()
}

/// One calendar entry from `getentries`; `None` when it lacks an id or dates.
pub fn calendar_entry(item: &Value) -> Option<Value> {
    let id = item["id"].as_i64()?;
    let start_date = item["startDate"].as_str()?;
    let end_date = item["endDate"].as_str().unwrap_or(start_date);
    let body = match item["text"].as_str() {
        Some(body) if !body.trim().is_empty() => body,
        _ => item["description"].as_str().unwrap_or_default(),
    };
    Some(json!({
        "id": id,
        "title": text(item, "title"),
        "text": plain_text(body),
        "allDay": item["isAllDayEvent"].as_bool().unwrap_or(false),
        "startDate": start_date,
        "endDate": end_date,
        "startTime": text(item, "startTime"),
        "endTime": text(item, "endTime"),
        "entryTypeId": item["calendarEntryTypeId"].as_i64(),
        "hasAttachments": item["hasAttachments"].as_bool().unwrap_or(false),
    }))
}

/// The selected child's calendar entries between two dates (inclusive), with attachment links
/// for entries that have them.
pub fn calendar(
    http: &mut Http,
    signal: &Signal,
    start: &str,
    end: &str,
) -> Result<(Vec<Value>, usize)> {
    let entries = http.read_app_data(
        "calendarv2/calendarv2/getentries",
        &[("startDate", start.to_owned()), ("endDate", end.to_owned())],
        signal,
        |value| value.as_array().cloned(),
    )?;
    let mut parsed = Vec::new();
    let mut skipped = 0;

    for item in &entries {
        let Some(mut entry) = calendar_entry(item) else {
            skipped += 1;
            continue;
        };

        if entry["hasAttachments"] == true {
            let id = entry["id"].as_i64().unwrap_or_default();
            let found = http.read_app_data(
                "calendarv2/calendarv2/getattachments",
                &[("id", id.to_string())],
                signal,
                |value| {
                    Some(match value {
                        Value::Array(_) => attachments(Some(value)),
                        _ => ["attachments", "items"]
                            .iter()
                            .find_map(|key| value.get(*key))
                            .map(|list| attachments(Some(list)))
                            .unwrap_or_default(),
                    })
                },
            );
            entry["attachments"] = json!(found.unwrap_or_default());
        }
        parsed.push(entry);
    }
    parsed.sort_by(|a, b| {
        (text(a, "startDate"), text(a, "startTime"))
            .cmp(&(text(b, "startDate"), text(b, "startTime")))
    });
    Ok((parsed, skipped))
}

/// The selected child's timetable lessons between two dates (inclusive). The Hub's week view
/// asks `gettimetablelist` with an exclusive `end`.
pub fn timetable(http: &mut Http, signal: &Signal, start: &str, end: &str) -> Result<Feed> {
    let day = crate::js::iso_datetime(&format!("{end}T00:00:00Z")).ok_or(Fail::Unknown)?;
    let after = &crate::js::iso_string(day + 86_400_000.0)[..10];
    http.read_app_data(
        "timetable/timetable/gettimetablelist",
        &[("start", start.to_owned()), ("end", after.to_owned())],
        signal,
        |value| {
            let (items, skipped) = shapes::items(&shapes::TIMETABLE_ENTRY, value.as_array()?);
            Some(Feed { items, skipped })
        },
    )
}

/// One news item from `GetNewsList`; `None` without an id.
pub fn news_item(item: &Value) -> Option<Value> {
    Some(json!({
        "id": item["id"].as_i64()?,
        "title": text(item, "title"),
        "text": plain_text(item["content"].as_str().unwrap_or_default()),
        "publishedDate": text(item, "publishedDate"),
        "publishedBy": text(item, "publishedBy"),
        "attachments": attachments(item.get("attachments")),
    }))
}

/// The news items visible to the selected child, newest first.
pub fn news(http: &mut Http, signal: &Signal) -> Result<(Vec<Value>, usize)> {
    let items = http.read_app_data(
        "Communication/News/GetNewsList",
        &[
            ("pageSize", "-1".to_owned()),
            ("sortBy", "lastPublishDate___SORT_DESC".to_owned()),
        ],
        signal,
        |value| value.get("items")?.as_array().cloned(),
    )?;
    let parsed: Vec<Value> = items.iter().filter_map(news_item).collect();
    let skipped = items.len() - parsed.len();
    Ok((parsed, skipped))
}

/// One learning-log post; `None` without an id.
pub fn learnlog_entry(item: &Value) -> Option<Value> {
    Some(json!({
        "id": item["id"].as_i64()?,
        "title": text(item, "title"),
        "text": plain_text(item["text"].as_str().unwrap_or_default()),
        "subjects": text(item, "subjectsCoursesDisplayString"),
        "group": text(item, "groupName"),
        "lastModified": text(item, "lastModifiedOn"),
        "attachments": attachments(item.get("attachments")),
        "mediaCount": item["media"].as_array().map_or(0, Vec::len),
    }))
}

/// The selected child's learning-log posts.
pub fn learnlog(http: &mut Http, signal: &Signal) -> Result<(Vec<Value>, usize)> {
    let items = http.read_app_data("learnlog/learnlog/getlearnlogs", &[], signal, |value| {
        value.as_array().cloned()
    })?;
    let parsed: Vec<Value> = items.iter().filter_map(learnlog_entry).collect();
    let skipped = items.len() - parsed.len();
    Ok((parsed, skipped))
}

/// Merge items seen in several children's contexts by `id`, keeping first-seen order and listing
/// the children each was visible to.
pub fn merge_by_id(per_child: Vec<(Pupil, Vec<Value>)>) -> Vec<Value> {
    let mut merged: Vec<Value> = Vec::new();

    for (pupil, items) in per_child {
        for item in items {
            match merged.iter_mut().find(|known| known["id"] == item["id"]) {
                Some(known) => {
                    if let Some(ids) = known.get_mut("childIds").and_then(Value::as_array_mut) {
                        ids.push(json!(pupil.id));
                    }
                }
                None => {
                    let mut item = item;
                    if let Some(object) = item.as_object_mut() {
                        object.insert("childIds".to_owned(), json!([pupil.id]));
                    }
                    merged.push(item);
                }
            }
        }
    }
    merged
}

/// Decode the HTML entities InfoMentor leaves in a message's subject, sender names and body.
pub fn decode_message(mut message: Value) -> Value {
    for key in ["messageSubject", "messageBodyPlainText"] {
        if let Some(text) = message[key].as_str() {
            message[key] = json!(decode_text(text));
        }
    }
    let decode = |user: &mut Value| {
        if let Some(name) = user["displayName"].as_str() {
            user["displayName"] = json!(decode_text(name));
        }
    };
    decode(&mut message["sentUser"]);
    if let Some(users) = message.get_mut("toUsers").and_then(Value::as_array_mut) {
        users.iter_mut().for_each(decode);
    }
    message
}

/// InfoMentor delivers some messages as several copies with their own ids (same sender,
/// subject and day). Keep the first of each and list the others' ids in `duplicateIds`, so an
/// agent reports it once; any copy's id still opens it.
pub fn fold_duplicates(items: Vec<Value>) -> Vec<Value> {
    let key = |item: &Value| {
        (
            item["sentUser"]["id"].as_i64(),
            text(item, "messageSubject"),
            text(item, "timeSent"),
        )
    };
    let mut folded: Vec<Value> = Vec::new();

    for item in items {
        match folded.iter_mut().find(|known| key(known) == key(&item)) {
            Some(known) => {
                if known.get("duplicateIds").is_none() {
                    known["duplicateIds"] = json!([]);
                }
                if let Some(ids) = known["duplicateIds"].as_array_mut() {
                    ids.push(item["id"].clone());
                }
                let seen = item["childIds"].as_array().cloned().unwrap_or_default();
                if let Some(ids) = known.get_mut("childIds").and_then(Value::as_array_mut) {
                    for id in seen {
                        if !ids.contains(&id) {
                            ids.push(id);
                        }
                    }
                }
            }
            None => folded.push(item),
        }
    }
    folded
}

/// A message's details, or `None` when InfoMentor answers an empty body: the message is not
/// visible to the selected child.
pub fn message_if_visible(
    http: &mut Http,
    signal: &Signal,
    id: i64,
    shape: impl Fn(&Value) -> Option<Value>,
) -> Result<Option<Value>> {
    let body = http.post_app(
        "Message/message/GetMessage",
        &[("id", id.to_string())],
        signal,
    )?;

    if body.trim().is_empty() {
        return Ok(None);
    }
    crate::js::parse(&body)
        .as_ref()
        .and_then(shape)
        .map(Some)
        .ok_or(Fail::new(
            Code::UnexpectedPage,
            "InfoMentor school data is unavailable or its format has changed.",
        ))
}

/// The child entry a per-child result is reported under.
pub fn child(pupil: &Pupil, fields: Map<String, Value>) -> Value {
    let mut object = Map::new();
    object.insert("childId".to_owned(), json!(pupil.id));
    object.insert("name".to_owned(), json!(pupil.name));
    object.extend(fields);
    Value::Object(object)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn calendar_entries_become_plain_text() {
        let entry = calendar_entry(&json!({
            "id": 5, "title": "Skridskor", "text": "<p>Ta med <b>hjälm</b></p>",
            "description": "<p>x</p>", "isAllDayEvent": true, "startDate": "2026-12-03",
            "endDate": "2026-12-03", "startTime": "", "endTime": "", "calendarEntryTypeId": 2,
            "hasAttachments": false, "extra": 1
        }))
        .unwrap();
        assert_eq!(entry["text"], "Ta med hjälm");
        assert_eq!(entry["allDay"], true);
        assert!(entry.get("extra").is_none());
        assert!(calendar_entry(&json!({"title": "no id"})).is_none());
    }

    #[test]
    fn news_attachments_stay_on_infomentor() {
        let item = news_item(&json!({
            "id": 1, "title": "Lucia", "content": "<div>Välkomna</div>",
            "publishedDate": "2026-11-30T12:00:00", "publishedBy": "Rektor",
            "attachments": [
                {"title": "Program", "url": "/Resources/Resource/Download/1?api=IM2"},
                {"title": "Elsewhere", "url": "https://example.com/x"}
            ]
        }))
        .unwrap();
        assert_eq!(item["text"], "Välkomna");
        let links = item["attachments"].as_array().unwrap();
        assert!(
            links[0]["url"]
                .as_str()
                .unwrap()
                .ends_with("/Resources/Resource/Download/1?api=IM2")
        );
        assert_eq!(links[1]["url"], Value::Null);
    }

    #[test]
    fn message_copies_fold_into_one() {
        let message = |id: i64, subject: &str| json!({"id": id, "sentUser": {"id": 7, "displayName": "A"}, "messageSubject": subject, "timeSent": "2026-11-19"});
        let folded = fold_duplicates(vec![
            message(11, "Skridskor"),
            message(10, "Skridskor"),
            message(9, "Simning"),
        ]);
        assert_eq!(folded.len(), 2);
        assert_eq!(folded[0]["duplicateIds"], json!([10]));
        assert!(folded[1].get("duplicateIds").is_none());
        assert!(folded[0].get("childIds").is_none());

        let decoded = decode_message(json!({
            "messageSubject": "Åk 1 &amp; 2", "sentUser": {"id": 1, "displayName": "L&amp;A"},
            "toUsers": [{"id": 2, "displayName": "J&amp;J"}], "messageBodyPlainText": "a &amp; b"
        }));
        assert_eq!(decoded["messageSubject"], "Åk 1 & 2");
        assert_eq!(decoded["sentUser"]["displayName"], "L&A");
        assert_eq!(decoded["toUsers"][0]["displayName"], "J&J");
        assert_eq!(decoded["messageBodyPlainText"], "a & b");
        // A list item has no recipients and must not gain the key.
        let listed = decode_message(
            json!({"messageSubject": "s", "sentUser": {"id": 1, "displayName": "A"}}),
        );
        assert!(listed.get("toUsers").is_none());
    }

    #[test]
    fn merged_items_list_every_child_that_saw_them() {
        let pupil = |id: &str| Pupil {
            id: id.to_owned(),
            name: id.to_owned(),
            selected: false,
            switch_url: None,
        };
        let merged = merge_by_id(vec![
            (pupil("a"), vec![json!({"id": 1}), json!({"id": 2})]),
            (pupil("b"), vec![json!({"id": 2}), json!({"id": 3})]),
        ]);
        assert_eq!(
            merged,
            vec![
                json!({"id": 1, "childIds": ["a"]}),
                json!({"id": 2, "childIds": ["a", "b"]}),
                json!({"id": 3, "childIds": ["b"]}),
            ]
        );
    }
}
