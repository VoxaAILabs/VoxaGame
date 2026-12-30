# Working in VoxaGame

1. Read [CONTRIBUTING.md](CONTRIBUTING.md) for setup and security rules.
2. Find your task in [docs/CODEBASE-MAP.md](docs/CODEBASE-MAP.md). Read the owner and its regression test together.
3. Check [docs/ARCHITECTURE-MVP.md §8](docs/ARCHITECTURE-MVP.md#strangler) before extending a large file.
   Keep new behavior in a domain module. The five frozen files may delegate or receive necessary fixes.

On the dual-account setup, never start a branch name with `kf953741/`. Keep `kf953741` active globally.
Scope GitHub commands per call, e.g. `GH_TOKEN="$(gh auth token --user oldold-King)" gh api user --jq .login`.
The [author guard](.github/workflows/author-identity-guard.yml) checks each PR commit's author and committer against `oldold-King <kang953741@gmail.com>`.

Run `node scripts/dev-check.mjs --base HEAD --plan` for local changes and the map's first check for your task.
Use [fast feedback](docs/development/fast-feedback.md) to widen coverage before the full PR checks.
