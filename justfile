ai_review_ci_schema_version := "1"
ai_review_ci_profile := "bun-playwright"
ai_review_ci_ref := "main"
ai_review_ci_release_channel := "main"
ai_review_ci_workflow_template_version := "1"
ai_review_ci_local_delegation := "global-justfile"
ai_review_ci_default_branch := "main"

[doc("List available recipes.")]
[private]
default:
    @just --list

[private]
dev:
    direnv exec . bun run dev

[private]
build:
    bun run build

[private]
test:
    @just -f ~/ai-review-ci/justfiles/bun.just -d . _tsc
    @just -f ~/ai-review-ci/justfiles/bun.just -d . _bun-test

[private]
test-ci:
    @just -f ~/ai-review-ci/justfiles/bun.just -d . test-ci
    @just -f ~/ai-review-ci/justfiles/bun.just -d . app-boot

[private]
app-boot:
    @just -f ~/ai-review-ci/justfiles/bun.just -d . app-boot

[private]
_ci-setup:
    @printf 'PORT=3002\n' >> "${GITHUB_ENV:?GITHUB_ENV is required}"

[doc("Run one test file or an exact case in that file.")]
test-file file case="":
    @ai-test-focus --runner vitest --file {{quote(file)}} {{if case == "" { "" } else { "--case " + quote(case) }}}

[private]
test-commit:
    @ai-review-ci local-check --scope staged

[private]
test-push:
    @ai-review-ci local-check --scope push

[doc("Run the scheduled whole-tree audit (semgrep and debt scans) through the central implementation.")]
[private]
ambient:
    @just -f ~/ai-review-ci/justfiles/bun.just -d . ambient
