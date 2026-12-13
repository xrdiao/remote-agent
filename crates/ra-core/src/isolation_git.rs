use crate::{Error, Result};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};

const HOOKS_DISABLED: &str = if cfg!(windows) { "core.hooksPath=NUL" } else { "core.hooksPath=/dev/null" };

fn output(command: &mut Command) -> std::result::Result<String, String> {
    let Output { status, stdout, stderr } = command.stdin(Stdio::null()).output()
        .map_err(|error| error.to_string())?;
    let stdout = String::from_utf8_lossy(&stdout);
    let stderr = String::from_utf8_lossy(&stderr);
    if status.success() {
        Ok(stdout.trim_end().to_owned())
    } else {
        let message = format!("{status}\n{stdout}\n{stderr}");
        let mut end = message.len().min(12000);
        while !message.is_char_boundary(end) { end -= 1; }
        Err(message[..end].to_owned())
    }
}

fn git(directory: &Path, arguments: &[&str]) -> std::result::Result<String, String> {
    output(Command::new("git").arg("-C").arg(directory)
        .args(["-c", HOOKS_DISABLED, "-c", "gc.auto=0"])
        .env_remove("GIT_DIR").env_remove("GIT_WORK_TREE").env_remove("GIT_INDEX_FILE").env_remove("GIT_COMMON_DIR")
        .env("GIT_TERMINAL_PROMPT", "0").env("GIT_EDITOR", "true")
        .args(arguments))
}

pub fn parameters(args: &Value) -> Result<Option<Value>> {
    let mode = args.get("isolation").map(|mode| mode.as_str().unwrap_or_default()).unwrap_or("current");
    if mode == "current" && args.get("base").is_none() && args.get("target_branch").is_none() {
        return Ok(None);
    }
    if !matches!(mode, "worktree" | "clone") {
        return Err(Error::invalid("invalid_task_isolation"));
    }
    let mut options = json!({"mode":mode});
    for field in ["base", "target_branch"] {
        if let Some(value) = args.get(field) {
            let value = value.as_str().filter(|value| !value.is_empty() && value.len() <= 256 && !value.starts_with('-')
                && !value.contains(char::is_control)).ok_or(Error::invalid("invalid_task_isolation"))?;
            options[field] = json!(value);
        }
    }
    Ok(Some(options))
}

fn repo(source: &Path) -> std::result::Result<PathBuf, String> {
    let top = git(source, &["rev-parse", "--show-toplevel"])?;
    let common = git(source, &["rev-parse", "--path-format=absolute", "--git-common-dir"])?;
    let top = Path::new(&top).canonicalize().map_err(|error| error.to_string())?;
    let common = Path::new(&common).canonicalize().map_err(|error| error.to_string())?;
    if top != source || common == source {
        return Err("Expected the root of an authorized Git worktree".into());
    }
    Ok(common)
}

fn scratch(source: &Path, common: &Path) -> std::result::Result<PathBuf, String> {
    if common.starts_with(source) {
        return Ok(common.join("ra-isolation"));
    }
    let name = ".runtime/ra-isolation";
    if !git(source, &["ls-files", "--", name])?.is_empty() {
        return Err("Isolation workspace directory overlaps tracked project files".into());
    }
    Ok(source.join(name))
}

fn linked_target(source: &Path, common: &Path, target: &str) -> std::result::Result<(), String> {
    if !common.starts_with(source) && git(source, &["symbolic-ref", "HEAD"])? != target {
        return Err("The target must be the authorized linked worktree’s checked-out branch".into());
    }
    Ok(())
}

fn resolve(source: &Path, revision: &str) -> std::result::Result<String, String> {
    git(source, &["rev-parse", "--verify", "--end-of-options", &format!("{revision}^{{commit}}")])
}

fn create_directory(path: &Path) -> Result<()> {
    match std::fs::create_dir(path) {
        Ok(()) => (),
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => (),
        Err(_) => return Err(Error::invalid("isolation_workspace_unavailable")),
    }
    if path.canonicalize().ok().as_deref() != Some(path) || !path.is_dir() {
        return Err(Error::invalid("isolation_workspace_unavailable"));
    }
    Ok(())
}

pub fn prepare(source: &Path, id: &str, options: &Value) -> Result<Value> {
    let common = repo(source).map_err(|_| Error::invalid("isolation_repository_required"))?;
    let target = match options["target_branch"].as_str() {
        Some(target) => target.to_owned(),
        None => git(source, &["symbolic-ref", "--short", "HEAD"]).map_err(|_| Error::invalid("isolation_target_branch_required"))?,
    };
    let target_ref = format!("refs/heads/{target}");
    git(source, &["check-ref-format", &target_ref]).map_err(|_| Error::invalid("invalid_isolation_target_branch"))?;
    resolve(source, &target_ref).map_err(|_| Error::invalid("invalid_isolation_target_branch"))?;
    let base = resolve(source, options["base"].as_str().unwrap_or(&target_ref))
        .map_err(|_| Error::invalid("invalid_isolation_base"))?;
    linked_target(source, &common, &target_ref).map_err(|_| Error::invalid("invalid_isolation_target_branch"))?;
    let parent = scratch(source, &common).map_err(|_| Error::invalid("isolation_workspace_unavailable"))?;
    if !common.starts_with(source) {
        create_directory(&source.join(".runtime"))?;
    }
    create_directory(&parent)?;
    let directory = parent.join(id);
    let path = directory.to_str().ok_or(Error::invalid("invalid_task_project"))?;
    let branch = format!("ra-task/{id}");
    let mode = options["mode"].as_str().unwrap_or_default();
    let result = if mode == "worktree" {
        git(source, &["worktree", "add", "-b", &branch, path, &base])
    } else {
        let source_path = source.to_str().ok_or(Error::invalid("invalid_task_project"))?;
        git(source, &["clone", "--no-local", "--no-checkout", "--", source_path, path])
            .and_then(|_| git(&directory, &["fetch", "--no-tags", "origin", &base]))
            .and_then(|_| {
                // A clone does not inherit repo-local identity. Keep commits and rebases
                // consistent with worktrees without copying remotes, hooks or credentials.
                for key in ["user.name", "user.email"] {
                    if let Ok(value) = git(source, &["config", "--local", "--get", key]) {
                        git(&directory, &["config", "--local", key, &value])?;
                    }
                }
                git(&directory, &["checkout", "-b", &branch, &base])
            })
    };
    let record = json!({"mode":mode,"path":path,"source":source,"git_dir":common,"branch":branch,
        "base_commit":base,"target_branch":target});
    if result.is_err() {
        let _ = cleanup(&record);
        return Err(Error::invalid("isolation_workspace_creation_failed"));
    }
    Ok(record)
}

fn workspace(record: &Value) -> std::result::Result<(&Path, &Path, &str), String> {
    let field = |field| record[field].as_str().ok_or_else(|| format!("Missing {field}"));
    let source = Path::new(field("source")?);
    let directory = Path::new(field("path")?);
    let branch = field("branch")?;
    let id = branch.strip_prefix("ra-task/").ok_or("Invalid worker branch")?;
    uuid::Uuid::parse_str(id).map_err(|_| "Invalid worker branch")?;
    let common = repo(source)?;
    if common != Path::new(field("git_dir")?) || scratch(source, &common)?.join(id) != directory
        || std::fs::canonicalize(directory).ok().as_deref() != Some(directory) {
        return Err("Isolated workspace identity changed".into());
    }
    Ok((source, directory, branch))
}

fn clean(directory: &Path, exclude_scratch: bool) -> std::result::Result<(), String> {
    let mut arguments = vec!["status", "--porcelain=v1", "--untracked-files=all"];
    if exclude_scratch {
        arguments.extend(["--", ".", ":(top,exclude).runtime/ra-isolation"]);
    }
    let status = git(directory, &arguments)?;
    if status.is_empty() { Ok(()) } else { Err(format!("Working tree has changes:\n{status}")) }
}

pub fn prepare_merge(record: &Value) -> std::result::Result<Value, String> {
    let (source, directory, branch) = workspace(record)?;
    let target = record["target_branch"].as_str().ok_or("Missing target branch")?;
    let reference = format!("refs/heads/{target}");
    let common = repo(source)?;
    linked_target(source, &common, &reference)?;
    let previous = resolve(source, &reference)?;
    let expected = resolve(directory, &format!("refs/heads/{branch}"))?;
    if resolve(directory, "HEAD")? != expected || git(directory, &["symbolic-ref", "HEAD"])? != format!("refs/heads/{branch}") {
        return Err("Worker must finish on its assigned branch".into());
    }
    clean(directory, false)?;
    let base = record["base_commit"].as_str().ok_or("Missing base commit")?;
    git(directory, &["merge-base", "--is-ancestor", base, &expected])?;
    if record["mode"] == "clone" {
        git(directory, &["fetch", "--no-tags", source.to_str().ok_or("Invalid source path")?, &previous])?;
    }
    if let Err(conflict) = git(directory, &["rebase", "--onto", &previous, base]) {
        let abort = git(directory, &["rebase", "--abort"]).unwrap_or_else(|error| error);
        return Err(format!("git rebase failed\n{conflict}\n{abort}"));
    }
    let commit = resolve(directory, "HEAD")?;
    let check = project_check(source, directory, &previous)?;
    clean(directory, false)?;
    if resolve(directory, "HEAD")? != commit || resolve(source, &reference)? != previous {
        return Err("Worker or target branch changed during project checks".into());
    }
    Ok(json!({"commit":commit,"previous":previous,"check_output":check}))
}

pub fn apply_merge(record: &Value, mut receipt: Value) -> std::result::Result<Value, String> {
    let (source, directory, branch) = workspace(record)?;
    let common = repo(source)?;
    let target = record["target_branch"].as_str().ok_or("Missing target branch")?;
    let reference = format!("refs/heads/{target}");
    let commit = receipt["commit"].as_str().ok_or("Missing checked commit")?;
    let previous = receipt["previous"].as_str().ok_or("Missing expected target commit")?;
    linked_target(source, &common, &reference)?;
    clean(directory, false)?;
    if git(directory, &["symbolic-ref", "HEAD"])? != format!("refs/heads/{branch}")
        || resolve(directory, "HEAD")? != commit || resolve(source, &reference)? != previous {
        return Err("Worker or target branch changed after project checks".into());
    }
    if record["mode"] == "clone" {
        git(source, &["fetch", "--no-tags", "--no-write-fetch-head", directory.to_str().ok_or("Invalid worker path")?, commit])?;
    }
    if git(source, &["symbolic-ref", "-q", "HEAD"]).ok().as_deref() == Some(reference.as_str()) {
        clean(source, !common.starts_with(source))?;
        git(source, &["merge", "--ff-only", "--no-edit", commit])?;
    } else {
        let worktrees = git(source, &["worktree", "list", "--porcelain"])?;
        if worktrees.lines().any(|line| line.strip_prefix("branch ") == Some(&reference)) {
            return Err("Target branch is checked out in another worktree".into());
        }
        git(source, &["update-ref", &reference, commit, previous])?;
    }
    receipt["cleanup_error"] = json!(cleanup(record).err());
    Ok(receipt)
}

fn project_check(source: &Path, directory: &Path, target: &str) -> std::result::Result<Option<String>, String> {
    let expected = if git(source, &["ls-tree", "--name-only", target, "--", "package.json"])?.is_empty() {
        None
    } else {
        let manifest = git(source, &["show", &format!("{target}:package.json")])?;
        let package: Value = serde_json::from_str(&manifest).map_err(|error| error.to_string())?;
        package["scripts"]["check"].as_str().map(str::to_owned)
    };
    let manifest = directory.join("package.json");
    let actual = match std::fs::read(manifest) {
        Ok(bytes) => serde_json::from_slice::<Value>(&bytes).map_err(|error| error.to_string())?,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Value::Null,
        Err(error) => return Err(error.to_string()),
    };
    let script = actual["scripts"]["check"].as_str();
    if expected.as_deref().is_some_and(|required| script != Some(required)) {
        return Err("npm run check is required by the target branch; the worker removed or changed its script".into());
    }
    if script.is_none() {
        return Ok(None);
    }
    output(Command::new(if cfg!(windows) { "npm.cmd" } else { "npm" })
        .args(["run", "check"]).current_dir(directory))
        .map(Some).map_err(|error| format!("npm run check failed\n{error}"))
}

pub fn cleanup(record: &Value) -> std::result::Result<(), String> {
    let (source, directory, branch) = workspace(record)?;
    if record["mode"] == "worktree" {
        clean(directory, false)?;
        git(source, &["worktree", "remove", "--force", directory.to_str().ok_or("Invalid worker path")?])?;
        git(source, &["branch", "-D", branch])?;
    } else {
        std::fs::remove_dir_all(directory).map_err(|error| error.to_string())?;
    }
    Ok(())
}
