#!/usr/bin/env bash
# CYAU-327 — closes the AX41 to everything but key-based SSH. Idempotent; runs as root, only from the ax41-vm
# workflow, before enroll and install:
#   harden.sh          — arms an automatic rollback, turns password logins off, loads the host firewall;
#   harden.sh confirm  — run over a NEW SSH connection: it proves the workflow still gets in, so it cancels
#                        the rollback.
# The firewall is a table of its own, reloaded at boot by its own unit: nftables.service and ufw are never used,
# because their `flush ruleset` would also wipe the rules Incus writes for the session VMs. Only the input hook
# is filtered: forwarding and NAT stay with Incus. The VM bridges keep reaching the host (DHCP, DNS, the egress
# proxy on port 3128); what a guest may reach there is still decided by its Incus ACL.
set -euo pipefail
[[ "${GITHUB_ACTIONS:-}" == true && "$(id -u)" == 0 ]]
mode=${1:-apply}
sshd_dropin=/etc/ssh/sshd_config.d/00-closeyourit-hardening.conf
ruleset=/etc/closeyourit-automator/host-firewall.nft
unit=closeyourit-host-firewall.service
rollback=closeyourit-host-rollback
rollback_seconds=180

if [[ $mode == confirm ]]; then
  # A timer that already fired means the rollback ran: the hardening is gone and the step must fail.
  systemctl is-active --quiet "$rollback.timer" || { echo 'harden: no rollback pending, the hardening was not kept' >&2; exit 1; }
  systemctl stop "$rollback.timer"
  systemctl reset-failed "$rollback.timer" "$rollback.service" 2>/dev/null || true
  echo 'harden: new SSH connection succeeded, automatic rollback cancelled'
  exit 0
fi
[[ $mode == apply ]] || { echo "harden: unknown mode: $mode" >&2; exit 2; }

export DEBIAN_FRONTEND=noninteractive
# Only the nft command: the package's own nftables.service stays disabled.
command -v nft >/dev/null || { apt-get update && apt-get install -y nftables; }
command -v systemd-run >/dev/null

# --- automatic rollback, cancelled only by `confirm` from a new connection -----------------------------------
systemctl stop "$rollback.timer" 2>/dev/null || true
systemctl reset-failed "$rollback.timer" "$rollback.service" 2>/dev/null || true
systemd-run --unit="$rollback" --on-active="$rollback_seconds" --timer-property=AccuracySec=1s \
  /bin/sh -c "rm -f '$sshd_dropin'; systemctl disable '$unit'; nft delete table inet closeyourit_host; systemctl reload ssh"
echo "harden: rollback armed, it runs in ${rollback_seconds}s unless confirmed"

# --- SSH: keys only ------------------------------------------------------------------------------------------
# sshd keeps the first value it reads, and sshd_config includes sshd_config.d/*.conf in name order before its
# own lines: `00-` wins over the image's `PasswordAuthentication yes` (sshd_config, 50-cloud-init.conf).
previous=$(mktemp)
had_dropin=no
if [[ -f $sshd_dropin ]]; then cp -p "$sshd_dropin" "$previous"; had_dropin=yes; fi
cat > "$sshd_dropin" <<'CONF'
# CYAU-327 — managed by deploy/ax41/harden.sh: key or certificate logins only.
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitEmptyPasswords no
PermitRootLogin prohibit-password
AuthenticationMethods publickey
CONF
chmod 0644 "$sshd_dropin"
install -d -m 0755 /run/sshd  # sshd -t refuses to run without its privilege separation directory
effective=$(sshd -T 2>&1) && sshd -t && valid=yes || valid=no
if [[ $valid == yes ]]; then
  for setting in 'passwordauthentication no' 'kbdinteractiveauthentication no' 'authenticationmethods publickey'; do
    grep -qx "$setting" <<<"$effective" || { echo "harden: sshd does not apply \"$setting\"" >&2; valid=no; }
  done
fi
if [[ $valid != yes ]]; then
  # The running sshd still has the old configuration: put the old file back and stop before any reload.
  if [[ $had_dropin == yes ]]; then cp -p "$previous" "$sshd_dropin"; else rm -f "$sshd_dropin"; fi
  rm -f "$previous"
  # Nothing changed yet, so there is nothing to roll back.
  systemctl stop "$rollback.timer" || true
  echo 'harden: sshd configuration rejected, nothing reloaded' >&2
  exit 1
fi
rm -f "$previous"
# reload (SIGHUP) keeps the open sessions, including the one running this script.
if systemctl is-active --quiet ssh; then systemctl reload ssh; fi
echo 'harden: sshd accepts keys only'

# --- firewall: only SSH comes in from outside, IPv4 and IPv6 ---------------------------------------------------
install -d -m 0755 /etc/closeyourit-automator
# Declaring the table, deleting it and writing it again in one `nft -f` swaps it atomically and leaves every
# other table (Incus, the Coworkers pilot) untouched.
cat > "$ruleset.new" <<'NFT'
# CYAU-327 — managed by deploy/ax41/harden.sh.
table inet closeyourit_host
delete table inet closeyourit_host
table inet closeyourit_host {
  chain input {
    type filter hook input priority filter; policy drop;
    iifname "lo" accept
    ct state established,related accept
    ct state invalid drop
    # The SSH rule comes before anything that could block it.
    tcp dport 22 accept
    # VM bridges: automator slots and build network, the Incus default bridge, the Coworkers pilot.
    iifname "ca-slot*" accept
    iifname "ca-build" accept
    iifname "incusbr0" accept
    iifname "cw-*" accept
    # IPv6 needs neighbour discovery and path MTU to work at all, SSH over IPv6 included.
    icmpv6 type { destination-unreachable, packet-too-big, time-exceeded, parameter-problem, nd-router-advert, nd-neighbor-solicit, nd-neighbor-advert } accept
  }
}
NFT
nft -c -f "$ruleset.new"
chmod 0644 "$ruleset.new"
mv "$ruleset.new" "$ruleset"
nft -f "$ruleset"

cat > "/etc/systemd/system/$unit" <<UNIT
[Unit]
Description=Automator host firewall: only SSH from outside (CYAU-327)
DefaultDependencies=no
Wants=network-pre.target
Before=network-pre.target shutdown.target
Conflicts=shutdown.target
[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/sbin/nft -f $ruleset
[Install]
WantedBy=sysinit.target
UNIT
systemctl daemon-reload
systemctl enable "$unit"
echo 'harden: active host firewall'
nft list table inet closeyourit_host
