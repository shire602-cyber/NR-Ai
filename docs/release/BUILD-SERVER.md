# Build server (self-hosted GitHub Actions runners)

> **Read first (2026-12-11, overrides the rest of this page where they differ):**
> - Host: the owner's new 128 GB PC, with four Ubuntu 24.04 VMs.
> - **One runner per VM.** CI jobs bind fixed host ports (Postgres 5432, app 5000-5003), so two
>   runners in one Linux install collide. Ignore "3 runners" on one VM in sections 1 and 3.
> - **Order, all after launch:** owner upgrades to GitHub Pro; repo goes private; check branch
>   protection and Railway; register the runners; set `CI_RUNNER` and test. Do not register a
>   runner while the repo is public. The order below and section 4 are superseded.
> - VMs get no secrets and no access to the home network.
> - Nightly backup, backup rehearsal and uptime workflows stay on GitHub's runners.
> - Fork pull requests already need approval for all outside contributors (set 2026-12-11).

Why: a private repo on the free plan gets only 2,000 Actions minutes a month. One CI run uses
about 171 job-minutes and about 100 runs start per day, so the free minutes would last hours.
A build server of our own has no minute limit, is usually faster, and keeps code on a machine we control.

Order: (1) build the server, (2) test it while the repo is still public, with fork-PR approval
required, (3) only then make the repo private.

CI is already wired for this. Every job in `.github/workflows/ci.yml` uses
`runs-on: ${{ vars.CI_RUNNER && fromJSON(vars.CI_RUNNER) || 'ubuntu-24.04' }}`.
With the repo variable `CI_RUNNER` unset, CI runs on GitHub's runners as before.

## 1. Get the server

1. Create an Ubuntu 24.04 LTS VM at any provider: 8 vCPU, 32 GB RAM, 160 GB SSD to start.
   It will host 3 runner instances.
2. Firewall: allow no inbound traffic except SSH from the owner's IP. Runners only connect outbound.
3. Log in over SSH and run `sudo apt-get update && sudo apt-get -y upgrade`.

## 2. Install the tools the jobs need

1. Docker Engine from Docker's official apt repo (follow https://docs.docker.com/engine/install/ubuntu/).
   Jobs use `services: postgres:16` and `docker compose up -d --build`, so Docker is required.
2. Create the runner user and give it Docker: `sudo adduser --disabled-password --gecos "" runner`
   then `sudo usermod -aG docker runner`.
3. Install packages: `sudo apt-get install -y poppler-utils git curl jq build-essential`.
4. Playwright system libraries: `sudo npx -y playwright install-deps chromium`
   (needs Node; `sudo apt-get install -y nodejs npm` is enough for this one command).
5. Jobs call `sudo` for `apt-get` and `chown`. Allow only those, passwordless:
   `echo 'runner ALL=(root) NOPASSWD: /usr/bin/apt-get, /usr/bin/chown' | sudo tee /etc/sudoers.d/runner`
   then `sudo chmod 440 /etc/sudoers.d/runner` and check with `sudo visudo -c`.
   Node 20.19+ comes from `actions/setup-node` inside the jobs; nothing to install for it.

## 3. Register 3 runners

1. In GitHub open the repo: Settings > Actions > Runners > New self-hosted runner > Linux, x64.
2. As the `runner` user (`sudo -iu runner`), follow the download and configure commands shown on
   that page. The registration token appears only there. Never paste it anywhere else, and never
   commit it. It expires after an hour.
3. Do this three times, each in its own directory (`~/runner-1`, `~/runner-2`, `~/runner-3`):
   - name: `nrai-1`, `nrai-2`, `nrai-3`
   - extra label: `nrai` (the default labels `self-hosted`, `linux`, `x64` stay)
4. Install each as a service, from its directory: `sudo ./svc.sh install runner && sudo ./svc.sh start`.
5. The Runners page should show all three as Idle.

## 4. Test it while the repo is public

1. First do section 6 (fork-PR approval), because a public repo plus a self-hosted runner is a risk.
2. Settings > Secrets and variables > Actions > Variables > New repository variable:
   name `CI_RUNNER`, value `["self-hosted","linux","x64","nrai"]`.
3. Push a branch or re-run CI on a trusted PR. Jobs should show as running on `nrai-*`.
   Fix missing tools on the server (a job fails with "command not found") and re-run.
4. Roll back at any time: delete the `CI_RUNNER` variable. CI goes straight back to GitHub's runners.

## 5. Housekeeping

1. Weekly cleanup of Docker images and volumes: as root, `crontab -e` and add
   `0 3 * * 0 docker system prune -af --volumes`.
2. Disk-space alert: set one at the provider (alert at 80% used), or a cron script that mails/pings you.
   CI work directories under `~/runner-*/_work` can be cleared when idle.
3. Security updates: `sudo apt-get install -y unattended-upgrades` and `sudo dpkg-reconfigure -plow unattended-upgrades`.
4. The runner program updates itself. If a runner shows Offline, run `sudo ./svc.sh status` in its directory.

## 6. Safety while the repo is public

1. Settings > Actions > General > "Fork pull request workflows from outside collaborators":
   choose "Require approval for all outside collaborators".
2. Never approve a fork PR run unless you have read the code: it would run on the build server.
3. Making the repo private removes this risk, since only people with repo access can start runs.

## 7. Make the repo private

1. Once CI is green on the build server: Settings > General > Danger Zone > Change visibility > Make private.
2. If Railway (or any other integration) asks to reconfirm its GitHub access, approve it, then
   check that the next deploy from `main` still starts.
