#!/usr/bin/env python3
"""Create a GitHub Release for the VS Code extension using the top CHANGELOG entry."""

from __future__ import annotations

import json
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path


REPOSITORY_ROOT = Path.cwd()
CHANGELOG_PATH = REPOSITORY_ROOT / "CHANGELOG.md"
PACKAGE_JSON_PATH = REPOSITORY_ROOT / "package.json"
BUILDS_DIR = REPOSITORY_ROOT / "builds"
GITHUB_REMOTE = "origin"
RELEASE_DISPLAY_NAME = "LocolandLGC"

VERSION_HEADING_RE = re.compile(
    r"^##\s+(?P<version>\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?:\s*(?:[—–-].*)?)\s*$",
    re.MULTILINE,
)
BULLET_RE = re.compile(r"^\s*[-*+]\s+.+")


def run(command: list[str], *, capture: bool = False) -> subprocess.CompletedProcess[str]:
    """Run a command and turn failures into readable release errors."""
    try:
        result = subprocess.run(
            command,
            cwd=REPOSITORY_ROOT,
            check=False,
            text=True,
            encoding="utf-8",
            errors="replace",
            stdout=subprocess.PIPE if capture else None,
            stderr=subprocess.PIPE if capture else None,
        )
    except FileNotFoundError as exc:
        raise RuntimeError(f"Не найдена команда '{command[0]}'. Установите её и добавьте в PATH.") from exc

    if result.returncode != 0:
        details = ""
        if capture:
            details = "\n".join(part.strip() for part in (result.stdout, result.stderr) if part and part.strip())
        message = f"Команда завершилась с ошибкой ({result.returncode}): {' '.join(command)}"
        if details:
            message += f"\n{details}"
        raise RuntimeError(message)
    return result


def get_latest_changelog_entry() -> tuple[str, str]:
    if not CHANGELOG_PATH.is_file():
        raise RuntimeError(f"Не найден файл чейнджлога: {CHANGELOG_PATH}")

    text = CHANGELOG_PATH.read_text(encoding="utf-8-sig")
    heading = VERSION_HEADING_RE.search(text)
    if not heading:
        raise RuntimeError(
            "В CHANGELOG.md не найден заголовок версии формата '## 0.2.4' или '## 0.2.4 — Changes'."
        )

    next_heading = re.search(r"^##\s+", text[heading.end() :], re.MULTILINE)
    section_end = heading.end() + next_heading.start() if next_heading else len(text)
    section = text[heading.end() : section_end]

    # Keep the latest version's bullet list, including any indented continuation lines.
    changes: list[str] = []
    for line in section.splitlines():
        if BULLET_RE.match(line):
            changes.append(line.strip())
        elif changes and line.strip() and (line.startswith(("  ", "\t"))):
            changes.append(line.strip())

    if not changes:
        raise RuntimeError(f"После заголовка версии {heading.group('version')} не найден список изменений.")

    return heading.group("version"), "\n".join(changes)


def load_manifest() -> tuple[str, str]:
    if not PACKAGE_JSON_PATH.is_file():
        raise RuntimeError(f"Не найден файл манифеста расширения: {PACKAGE_JSON_PATH}")

    try:
        manifest = json.loads(PACKAGE_JSON_PATH.read_text(encoding="utf-8-sig"))
    except json.JSONDecodeError as exc:
        raise RuntimeError(f"Не удалось прочитать package.json: {exc}") from exc

    name = manifest.get("name")
    version = manifest.get("version")
    if not isinstance(name, str) or not name.strip():
        raise RuntimeError("В package.json отсутствует корректное поле 'name'.")
    if not isinstance(version, str) or not version.strip():
        raise RuntimeError("В package.json отсутствует корректное поле 'version'.")
    return name.strip(), version.strip()


def ensure_git_repository() -> str:
    result = run(["git", "rev-parse", "--show-toplevel"], capture=True)
    return result.stdout.strip()


def create_or_reuse_tag(tag: str, release_title: str) -> None:
    # Fetch remote tags first so the script does not mistake an incomplete local tag list
    # for a first release.
    run(["git", "fetch", "--tags", GITHUB_REMOTE])

    head = run(["git", "rev-parse", "HEAD"], capture=True).stdout.strip()
    existing = subprocess.run(
        ["git", "rev-parse", "--verify", f"refs/tags/{tag}^{{commit}}"],
        cwd=REPOSITORY_ROOT,
        text=True,
        encoding="utf-8",
        errors="replace",
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        check=False,
    )

    if existing.returncode == 0:
        tagged_commit = existing.stdout.strip()
        if tagged_commit != head:
            raise RuntimeError(
                f"Тег {tag} уже существует, но указывает на другой коммит. "
                "Релиз остановлен, чтобы не перезаписывать тег."
            )
        print(f"Тег {tag} уже существует и указывает на текущий коммит.")
    else:
        run(["git", "tag", "-a", tag, "-m", release_title])
        print(f"Создан локальный тег {tag}.")

    # Safe for both a newly created tag and a tag that was already pushed.
    run(["git", "push", GITHUB_REMOTE, tag])


def main() -> int:
    try:
        if not shutil.which("git"):
            raise RuntimeError("Git не найден в PATH.")
        if not shutil.which("gh"):
            raise RuntimeError("GitHub CLI (gh) не найден в PATH. Установите его и выполните 'gh auth login'.")

        git_root = ensure_git_repository()
        if Path(git_root).resolve() != REPOSITORY_ROOT.resolve():
            raise RuntimeError(
                "Скрипт должен запускаться из корневой папки репозитория (там, где находятся package.json и CHANGELOG.md)."
            )

        version, changes = get_latest_changelog_entry()
        package_name, package_version = load_manifest()
        if package_version != version:
            raise RuntimeError(
                f"Версия не совпадает: CHANGELOG.md содержит {version}, а package.json — {package_version}. "
                "Синхронизируйте версии перед релизом."
            )

        artifact = BUILDS_DIR / f"{package_name}-{version}.vsix"
        if not artifact.is_file():
            raise RuntimeError(
                f"Не найден VSIX-билд: {artifact}\n"
                "Сначала выполните задачу 'Build Extension'."
            )

        tag = f"v{version}"
        release_title = f"{RELEASE_DISPLAY_NAME} {tag}"
        release_notes = f"**Changes:**\n\n{changes}\n"

        create_or_reuse_tag(tag, release_title)

        # Keep release notes in a temporary UTF-8 file so non-ASCII text and Markdown
        # are passed to GitHub CLI without shell quoting issues.
        with tempfile.NamedTemporaryFile(
            mode="w",
            encoding="utf-8",
            newline="\n",
            suffix=".md",
            prefix="locoland-release-notes-",
            delete=False,
        ) as notes_file:
            notes_file.write(release_notes)
            notes_path = Path(notes_file.name)

        try:
            run(
                [
                    "gh",
                    "release",
                    "create",
                    tag,
                    str(artifact),
                    "--title",
                    release_title,
                    "--notes-file",
                    str(notes_path),
                    "--verify-tag",
                ]
            )
        finally:
            notes_path.unlink(missing_ok=True)

        print(f"\nРелиз опубликован: {release_title}")
        print(f"Тег: {tag}")
        print(f"Артефакт: {artifact}")
        return 0

    except RuntimeError as exc:
        print(f"\nОШИБКА: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
