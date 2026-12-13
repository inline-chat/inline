//! Read saved local Codex projects on demand; never infer projects from recent
//! sessions or write Codex's state. Discovered paths use the existing registry.

use std::io::Read;

use super::*;

const MAX_CODEX_STATE_BYTES: u64 = 8 * 1024 * 1024;
const MAX_SAVED_PROJECTS: usize = 1_000;

#[derive(Deserialize)]
struct SavedProjects {
    #[serde(default, rename = "electron-saved-workspace-roots")]
    roots: Vec<serde_json::Value>,
    #[serde(default, rename = "local-projects")]
    projects: std::collections::BTreeMap<String, SavedProject>,
}

#[derive(Deserialize)]
struct SavedProject {
    #[serde(default, rename = "rootPaths")]
    roots: Vec<String>,
}

pub(super) fn codex_projects_path(provider_id: &str) -> Option<PathBuf> {
    if provider_id != "codex" {
        return None;
    }
    let home = env::var_os("CODEX_HOME")
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .or_else(|| env::var_os("HOME").map(|home| PathBuf::from(home).join(".codex")))?;
    home.is_absolute()
        .then(|| home.join(".codex-global-state.json"))
}

pub(super) fn project_choices(
    store: &BridgeStore,
    installation_id: &InstallationId,
    selected: Option<&WorkspaceId>,
    codex_state_path: Option<&Path>,
) -> Result<Vec<WorkspaceChoice>, Box<dyn std::error::Error + Send + Sync>> {
    if let Some(path) = codex_state_path {
        discover_saved_projects(store, installation_id, path)?;
    }
    // A projectless session still needs a provider cwd. Publish the ordinary
    // home workspace under a friendly label so clearing persists a real ID.
    let home = resolve_setup_workspace(None)?;
    let home_id = workspace_id(&home)?;
    store.discover_workspace(installation_id, &home_id, &home)?;
    store.refresh_workspace_availability(installation_id, now_seconds())?;
    let mut choices = store.project_workspace_choices(installation_id, selected)?;
    choices.retain(|choice| choice.workspace_id != home_id);
    choices.push(WorkspaceChoice {
        selected: !choices.iter().any(|choice| choice.selected),
        workspace_id: home_id,
        display_name: "No project".to_string(),
        parent_hint: None,
    });
    Ok(choices)
}

fn discover_saved_projects(
    store: &BridgeStore,
    installation_id: &InstallationId,
    state_path: &Path,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let file = match fs::File::open(state_path) {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error.into()),
    };
    let mut bytes = Vec::new();
    file.take(MAX_CODEX_STATE_BYTES + 1)
        .read_to_end(&mut bytes)?;
    if bytes.len() as u64 > MAX_CODEX_STATE_BYTES {
        return Err(io::Error::other("Codex project state exceeds the supported size").into());
    }
    let saved: SavedProjects = serde_json::from_slice(&bytes)
        .map_err(|_| io::Error::other("Codex saved projects could not be read"))?;
    let roots = saved
        .projects
        .values()
        .flat_map(|project| project.roots.iter().map(String::as_str))
        .chain(saved.roots.iter().filter_map(serde_json::Value::as_str))
        .collect::<std::collections::BTreeSet<_>>();
    if roots.len() > MAX_SAVED_PROJECTS {
        return Err(io::Error::other("Codex has more than 1000 saved projects").into());
    }
    let mut seen = HashSet::new();
    for root in roots {
        let path = Path::new(root);
        if !path.is_absolute() {
            continue;
        }
        let Some(canonical) = canonical_workspace(path)
            .ok()
            .and_then(|path| validate_workspace_choice(path).ok())
        else {
            continue;
        };
        if seen.insert(canonical.clone()) {
            store.discover_workspace(installation_id, &workspace_id(&canonical)?, &canonical)?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn saved_projects_include_modern_and_legacy_roots_beyond_recent_limit() {
        let directory = tempfile::tempdir().unwrap();
        let store = BridgeStore::open_in_memory().unwrap();
        let installation = InstallationId::new("project-test").unwrap();
        store
            .put_installation(&InstallationRecord {
                installation_id: installation.clone(),
                provider_id: ProviderId::new("codex").unwrap(),
                display_name: "Codex".to_string(),
                created_at: 1,
                updated_at: 1,
            })
            .unwrap();
        let selected = directory.path().join("selected");
        fs::create_dir(&selected).unwrap();
        let selected = fs::canonicalize(selected).unwrap();
        let selected_id = workspace_id(&selected).unwrap();
        store
            .select_workspace(&installation, &selected_id, &selected, 50)
            .unwrap();
        let before = store
            .workspace(&installation, &selected_id)
            .unwrap()
            .unwrap();
        let mut roots = Vec::new();
        for index in 0..12 {
            let path = directory.path().join(format!("project-{index:02}"));
            fs::create_dir(&path).unwrap();
            roots.push(path);
        }
        let state_path = directory.path().join("codex-state.json");
        let state = serde_json::to_vec(&serde_json::json!({
            "electron-saved-workspace-roots": [roots[0], selected, "/", "relative", null],
            "local-projects": {"saved": {"rootPaths": roots, "name": "Saved project"}},
            "active-workspace-roots": ["/this-is-not-a-project-catalog"],
            "ignored-field": "must not influence discovery"
        }))
        .unwrap();
        fs::write(&state_path, &state).unwrap();
        for _ in 0..2 {
            let choices =
                project_choices(&store, &installation, Some(&selected_id), Some(&state_path))
                    .unwrap();
            assert_eq!(choices.len(), 14);
            assert!(
                choices
                    .iter()
                    .any(|choice| choice.display_name == "No project")
            );
            assert!(choices.iter().any(|choice| choice.selected));
            assert_eq!(
                store
                    .default_workspace(&installation)
                    .unwrap()
                    .unwrap()
                    .workspace_id,
                selected_id
            );
            assert_eq!(
                store
                    .workspace(&installation, &selected_id)
                    .unwrap()
                    .unwrap(),
                before
            );
        }
        assert_eq!(
            fs::read(state_path).unwrap(),
            state,
            "Codex state is read-only"
        );
        assert_eq!(
            store
                .recent_workspace_choices(&installation, Some(&selected_id))
                .unwrap()
                .len(),
            8
        );
    }

    #[test]
    fn malformed_codex_project_state_fails_without_touching_existing_selection() {
        let directory = tempfile::tempdir().unwrap();
        let store = BridgeStore::open_in_memory().unwrap();
        let installation = InstallationId::new("project-test").unwrap();
        let state_path = directory.path().join("codex-state.json");
        assert!(discover_saved_projects(&store, &installation, &state_path).is_ok());
        fs::write(&state_path, b"{").unwrap();
        let error = discover_saved_projects(&store, &installation, &state_path).unwrap_err();
        assert_eq!(error.to_string(), "Codex saved projects could not be read");
    }
}
