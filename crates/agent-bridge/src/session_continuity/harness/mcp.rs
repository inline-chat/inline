//! MCP elicitations: what a server asks a person through the harness, as
//! Inline's forms and choices, and the answer in the server's own types.
//! Codex and Claude relay the same request, so both read it here.

use std::collections::HashSet;

use serde_json::{Map, Value, json};

use super::{
    Decision, DecisionId, DecisionKind, FieldAnswer, FieldId, FieldInput, FieldOption, FormField,
    QuestionForm,
};

/// A request that only asks to go ahead: no fields to fill in.
pub fn elicitation_is_message_only(schema: Option<&Value>) -> bool {
    match schema {
        None | Some(Value::Null) => true,
        Some(schema) => schema
            .get("properties")
            .and_then(Value::as_object)
            .is_some_and(Map::is_empty),
    }
}

/// The three answers MCP defines, in the words of the Codex TUI. The native
/// value is the response's `action`.
pub fn elicitation_decisions() -> Vec<Decision> {
    decisions([
        "Yes, provide the requested info",
        "No, but continue without it",
        "Cancel this request",
    ])
}

/// The same answers for a page to open.
pub fn link_decisions() -> Vec<Decision> {
    decisions(["Continue", "Continue without it", "Cancel"])
}

fn decisions([accept, decline, cancel]: [&str; 3]) -> Vec<Decision> {
    [
        ("accept", accept, DecisionKind::Accept),
        ("decline", decline, DecisionKind::Decline),
        ("cancel", cancel, DecisionKind::Cancel),
    ]
    .into_iter()
    .map(|(action, label, kind)| Decision {
        id: DecisionId::new(action).expect("static decision id"),
        label: label.to_owned(),
        kind,
        description: None,
        accepts_message: false,
        native: json!(action),
    })
    .collect()
}

/// A filled form as the response the server gets, each value in the type its
/// schema asks for.
pub fn elicitation_answer(schema: Option<&Value>, answers: &[FieldAnswer]) -> Value {
    let properties = schema.and_then(|schema| schema.get("properties"));
    let content: Map<String, Value> = answers
        .iter()
        .map(|answer| {
            let kind = properties
                .and_then(|properties| properties.get(answer.field.as_str()))
                .and_then(|field| field.get("type"))
                .and_then(Value::as_str)
                .unwrap_or("string");
            (
                answer.field.as_str().to_owned(),
                typed_answer(kind, &answer.values),
            )
        })
        .collect();
    json!({"action": "accept", "content": content})
}

/// The form for a server's `requestedSchema` (flat fields only, as MCP allows).
pub fn elicitation_form(message: Option<&str>, schema: &Value) -> Option<QuestionForm> {
    let required: HashSet<&str> = schema
        .get("required")
        .and_then(Value::as_array)
        .map(|required| required.iter().filter_map(Value::as_str).collect())
        .unwrap_or_default();
    let properties = schema.get("properties")?.as_object()?;
    let mut fields = Vec::new();
    for (name, property) in properties {
        let options = enum_options(property);
        let input = match property.get("type").and_then(Value::as_str) {
            _ if !options.is_empty() => FieldInput::Select {
                options,
                multiple: property.get("type").and_then(Value::as_str) == Some("array"),
                allow_other: false,
            },
            Some("boolean") => FieldInput::Toggle {
                default: property.get("default").and_then(Value::as_bool),
            },
            Some("number" | "integer") => FieldInput::Number {
                default: property.get("default").and_then(Value::as_number).cloned(),
                min: property.get("minimum").and_then(Value::as_number).cloned(),
                max: property.get("maximum").and_then(Value::as_number).cloned(),
            },
            _ => FieldInput::Text {
                multiline: false,
                default: string(property.get("default")),
            },
        };
        fields.push(FormField {
            id: FieldId::new(name.clone()).ok()?,
            header: string(property.get("title")),
            prompt: string(property.get("description"))
                .or_else(|| string(property.get("title")))
                .unwrap_or_else(|| name.clone()),
            input,
            required: required.contains(name.as_str()),
        });
    }
    Some(QuestionForm {
        title: message
            .filter(|message| !message.trim().is_empty())
            .map(str::to_owned),
        fields,
        asynchronous: false,
        auto_resolution_ms: None,
    })
}

fn enum_options(property: &Value) -> Vec<FieldOption> {
    let from = |values: Option<&Value>, titles: Option<&Value>| -> Vec<FieldOption> {
        let titles = titles.and_then(Value::as_array);
        values
            .and_then(Value::as_array)
            .map(|values| {
                values
                    .iter()
                    .enumerate()
                    .filter_map(|(index, value)| {
                        Some(FieldOption {
                            label: string(Some(value))?,
                            description: titles
                                .and_then(|titles| titles.get(index))
                                .and_then(|title| string(Some(title))),
                            preview: None,
                        })
                    })
                    .collect()
            })
            .unwrap_or_default()
    };
    let direct = from(property.get("enum"), property.get("enumNames"));
    if !direct.is_empty() {
        return direct;
    }
    // Titled choices: `oneOf` for one, `items.anyOf` for several (MCP
    // 2025-11-25 `TitledSingleSelectEnumSchema` / `TitledMultiSelectEnumSchema`).
    let titled = |choices: &Vec<Value>| -> Vec<FieldOption> {
        choices
            .iter()
            .filter_map(|option| {
                Some(FieldOption {
                    label: string(option.get("const"))?,
                    description: string(option.get("title")),
                    preview: None,
                })
            })
            .collect()
    };
    for pointer in ["/oneOf", "/anyOf", "/items/anyOf", "/items/oneOf"] {
        if let Some(choices) = property.pointer(pointer).and_then(Value::as_array) {
            let options = titled(choices);
            if !options.is_empty() {
                return options;
            }
        }
    }
    from(property.pointer("/items/enum"), None)
}

fn typed_answer(kind: &str, values: &[String]) -> Value {
    let first = values.first().cloned().unwrap_or_default();
    match kind {
        "boolean" => Value::Bool(matches!(first.as_str(), "true" | "yes" | "on" | "1")),
        // An integer goes out as one (`5`, never `5.0`): servers read the
        // field into an integer type.
        "integer" => {
            let text = first.trim();
            text.parse::<i64>()
                .map(serde_json::Number::from)
                .or_else(|_| text.parse::<u64>().map(serde_json::Number::from))
                .ok()
                .or_else(|| {
                    // "5.0" is still the integer 5; "5.5" is not an integer.
                    text.parse::<f64>()
                        .ok()
                        .filter(|value| value.fract() == 0.0 && value.abs() < 9.0e15)
                        .map(|value| serde_json::Number::from(value as i64))
                })
                .map_or(Value::String(first), Value::Number)
        }
        "number" => first
            .trim()
            .parse::<f64>()
            .ok()
            .and_then(serde_json::Number::from_f64)
            .map_or(Value::String(first), Value::Number),
        "array" => Value::Array(values.iter().cloned().map(Value::String).collect()),
        _ => Value::String(first),
    }
}

fn string(value: Option<&Value>) -> Option<String> {
    value?
        .as_str()
        .filter(|text| !text.is_empty())
        .map(str::to_owned)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn integer_answers_are_json_integers() {
        assert_eq!(typed_answer("integer", &["5".to_owned()]), json!(5));
        assert_eq!(typed_answer("integer", &["-3".to_owned()]), json!(-3));
        assert_eq!(
            typed_answer("integer", &["18446744073709551615".to_owned()]),
            json!(u64::MAX)
        );
        assert_eq!(typed_answer("integer", &[" 7.0 ".to_owned()]), json!(7));
        // Not an integer: sent as typed, for the server to refuse.
        assert_eq!(typed_answer("integer", &["5.5".to_owned()]), json!("5.5"));
        assert_eq!(typed_answer("number", &["2.5".to_owned()]), json!(2.5));
        assert_eq!(
            serde_json::to_string(&typed_answer("integer", &["5".to_owned()])).unwrap(),
            "5"
        );
    }
}
