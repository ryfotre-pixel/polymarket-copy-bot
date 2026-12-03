# Moving the bot to a Linux server

Step-by-step guide for moving the bot from the Windows PC to a small Linux server (Ubuntu 24.04, 1 GB RAM
is plenty). It is written so a person or an AI assistant can follow it exactly.

## Rules (read first)

1. **Never run two live bots.** If the PC bot and the server bot are both live, every bet is placed twice.
   The PC live bot must be stopped *before* the server live bot starts. After the move, never double-click
   `start-live-bot.bat` on the PC again.
2. **API keys never leave the owner's hands.** The owner copies `.env` to the server themselves (step 4).
   Never paste keys into a chat, email, screenshot, GitHub or a log, and never print `.env`.
3. **The live bot only starts in step 7**, after the read-only test passes. `.env` has `DRY_RUN=false`, so
   `npm start` and `polybot@start` place real orders.
4. **Keep the dashboard private.** It only listens on `127.0.0.1:4321`. Reach it through an SSH tunnel
   (step 8), never by opening port 4321 on the firewall.
5. **The server must be in the US** (ideally Chicago) and Polymarket US must accept it. Step 5 checks this.

In the commands below, `SERVER` means the server's IP address.

## 1. Prepare the server (as root)

```bash
apt update && apt upgrade -y
apt install -y git curl ufw
timedatectl set-timezone America/Chicago        # the 10 PM recap and "today" use local time
ufw allow OpenSSH && ufw --force enable          # only SSH is open; nothing else
adduser --disabled-password --gecos "" polybot   # the bot runs as this user, not root
mkdir -p /home/polybot/.ssh && cp ~/.ssh/authorized_keys /home/polybot/.ssh/ \
  && chown -R polybot:polybot /home/polybot/.ssh && chmod 700 /home/polybot/.ssh
```

## 2. Install Node.js 24 (as root)

```bash
curl -fsSL https://deb.nodesource.com/setup_24.x | bash -
apt install -y nodejs
node -v   # should print v24.x
```

## 3. Get the code and run the tests (as polybot)

```bash
su - polybot
git clone https://github.com/ryfotre-pixel/polymarket-copy-bot.git
cd polymarket-copy-bot
npm ci
npm test            # all tests should pass
npm run typecheck
```

## 4. The owner copies `.env` to the server

Do this from the PC in PowerShell. It copies the file over SSH; the keys are never shown anywhere.

```powershell
scp C:\Users\Owner\my-app\.env polybot@SERVER:~/polymarket-copy-bot/.env
```

Then on the server: `chmod 600 ~/polymarket-copy-bot/.env` (only the polybot user can read it).

## 5. Read-only test from the server

```bash
cd ~/polymarket-copy-bot
npx tsx tools/check-keys.ts     # reads the balance only; places no orders
```

It should print the account balance. If it fails with a location, region or access error, **stop here**:
Polymarket US is not accepting this server, and the bot stays on the PC.

## 6. Install the services (as root)

```bash
cp /home/polybot/polymarket-copy-bot/deploy/polybot@.service /etc/systemd/system/
systemctl daemon-reload
```

There is one service per part, all from the same file:

| Service | What it runs |
|---|---|
| `polybot@start` | **live bot** (real money) |
| `polybot@dashboard` | dashboard, phone watchdogs, 10 PM recap |
| `polybot@dry:sized` | paper bot |
| `polybot@dry:w9674` | paper bot |
| `polybot@dry:w9674-sized` | paper bot |

Each one restarts by itself if it crashes and starts again when the server reboots. Don't start anything yet.

## 7. The switch (owner and helper together, in this order)

**On the PC:**
1. In the live bot window press **Ctrl+C**, type **Y**, and wait for "Stopped. State saved".
   Close the window. Phone gets "Live bot stopped".
2. Close the paper bot windows and the dashboard window the same way.
3. Copy the records to the server (PowerShell):

```powershell
scp -r C:\Users\Owner\my-app\data C:\Users\Owner\my-app\data-sized C:\Users\Owner\my-app\data-w9674 C:\Users\Owner\my-app\data-w9674-sized polybot@SERVER:~/polymarket-copy-bot/
```

**On the server (as root):**

```bash
chown -R polybot:polybot /home/polybot/polymarket-copy-bot
systemctl enable --now polybot@start
journalctl -u polybot@start -n 40 --no-pager     # should list both wallets and the bankroll, no errors
systemctl enable --now polybot@dashboard polybot@dry:sized polybot@dry:w9674 polybot@dry:w9674-sized
systemctl status 'polybot@*' --no-pager | grep -E 'polybot@|Active'
```

Phone gets "Live bot started" with the same bankroll and record as on the PC. If the numbers differ, stop
the live bot (`systemctl stop polybot@start`) and check that `data/` was copied.

**Back on the PC:** rename `start-live-bot.bat` to `start-live-bot.OLD-ON-SERVER.txt` so it can't be
double-clicked by accident. The PC can now be turned off.

## 8. Open the dashboard from the PC

Run this in PowerShell and leave the window open, then browse to http://localhost:4321:

```powershell
ssh -N -L 4321:127.0.0.1:4321 polybot@SERVER
```

## 9. Outside dead-man check (recommended)

The dashboard warns when the live bot stops, but it can't warn if the whole server is down. So:

1. Make a free check at https://healthchecks.io: period **10 minutes**, grace **10 minutes**. Under
   Integrations add the phone (ntfy, email or the app).
2. Put its ping URL in the server's `.env` as `HEALTHCHECK_URL=...` (`nano ~/polymarket-copy-bot/.env`).
3. `systemctl restart polybot@start`. The live bot pings every 5 minutes; if pings stop, healthchecks.io
   alerts the phone.

## Day-to-day commands (on the server)

| Task | Command |
|---|---|
| Is everything running? | `systemctl status 'polybot@*' --no-pager \| grep -E 'polybot@\|Active'` |
| Live bot log | `journalctl -u polybot@start -f` (Ctrl+C to stop watching) |
| Restart the live bot (as root) | `systemctl restart polybot@start` |
| Stop the live bot (as root) | `systemctl stop polybot@start` |
| Update to the newest code | `cd ~/polymarket-copy-bot && git pull && npm ci && npm test`, then as root `systemctl restart 'polybot@*'` |
| Trade history | `~/polymarket-copy-bot/data/trades.log` |

A stop or restart lets the bot finish its current step and save first (it waits up to 30 seconds).

## Going back to the PC

Stop the server bot first (`systemctl disable --now polybot@start`), copy `data/` back to the PC with `scp`,
then start the PC bot. The rule is the same either way: one live bot at a time.
