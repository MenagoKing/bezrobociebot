#!/bin/bash
echo
echo " Polaczenie z serwerem SolDesk. Dopoki to okno jest otwarte, dzialaja:"
echo
echo "   Panel bota:      http://127.0.0.1:8787"
echo "   Ekrany serwera:  1 = http://127.0.0.1:6080/vnc.html"
echo "                    2 = http://127.0.0.1:6081/vnc.html"
echo "                    3 = http://127.0.0.1:6082/vnc.html"
echo "   Swoj ekran wybierasz w panelu (gorny pasek: \"Moj ekran\")."
echo
echo " Zamkniecie tego okna rozlacza TYLKO podglad - bot na serwerze dziala dalej."
echo
(sleep 4; open http://127.0.0.1:8787) &
OPENER=$!
ssh -i "$HOME/.ssh/soldesk_vps" -N \
  -o StrictHostKeyChecking=accept-new -o ServerAliveInterval=30 -o ExitOnForwardFailure=yes \
  -L 8787:127.0.0.1:8787 -L 6080:127.0.0.1:6080 -L 6081:127.0.0.1:6081 -L 6082:127.0.0.1:6082 \
  ubuntu@77.216.202.77
kill "$OPENER" 2>/dev/null
echo
echo " Polaczenie zakonczone. Przy bledzie \"Address already in use\" zamknij drugie okno polaczenia."
read -n 1 -s -r -p " Nacisnij dowolny klawisz..."
echo
