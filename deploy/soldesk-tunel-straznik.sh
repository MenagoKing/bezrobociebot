#!/bin/bash
# Strażnik tunelu pump.fun. pump.fun blokuje adresy serwerowni, więc Chrome kont pump.fun idzie przez SOCKS na
# 127.0.0.1:1080 — tunel `ssh -R 1080` z komputera domowego (SolDesk-tunel-pumpfun.cmd, pętla z ponawianiem).
#
# Problem (06.12.2026): połączenie tunelu „na pół martwe” — sshd trzymał port 1080 przez 4 h, ruch przez niego
# kończył się timeoutem (callouty pump.fun: net::ERR_TIMED_OUT), a pętla na komputerze domowym nie mogła się podpiąć,
# bo port był zajęty. ClientAliveInterval tego nie wykrył (dane utknęły w kolejce wysyłania).
#
# Strażnik: gdy port 1080 nasłuchuje, ale 3 kolejne próby połączenia przez tunel nie dostają ŻADNEJ odpowiedzi HTTP
# (403 od Cloudflare też jest odpowiedzią = tunel działa), zamyka proces sshd trzymający port. Pętla na komputerze
# domowym podpina się wtedy od nowa w ~15 s. Gdy komputer domowy jest wyłączony, portu nie ma — strażnik nic nie robi.
set -u
P=$(ss -ltnp | grep '127.0.0.1:1080 ' | grep -o 'pid=[0-9]*' | head -1 | cut -d= -f2)
[ -z "$P" ] && exit 0
for i in 1 2 3; do
  if curl -s -o /dev/null -m 20 --socks5-hostname 127.0.0.1:1080 https://pump.fun/; then
    exit 0
  fi
  sleep 10
done
# sprawdzenie trwa ~70 s — w tym czasie tunel mógł się zerwać i podpiąć od nowa (inny proces): wtedy nic nie robimy
NOW=$(ss -ltnp | grep '127.0.0.1:1080 ' | grep -o 'pid=[0-9]*' | head -1 | cut -d= -f2)
[ "$NOW" = "$P" ] || exit 0
logger -t soldesk-tunel "tunel pump.fun (port 1080) nie przepuszcza ruchu — zamykam martwe połączenie sshd $P"
kill "$P" 2>/dev/null || true
