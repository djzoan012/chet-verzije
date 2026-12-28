# Chet server

Budi telefon kad neko zove ili piše, preko Firebase obaveštenja. Radi na besplatnom Cloudflare Workers planu.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/djzoan012/chet-verzije/tree/main/server)

`FIREBASE_KLJUC` je ceo tekst fajla iz Firebase → Project settings → Service accounts → Generate new private key. Ključ daje pun pristup bazi: unosi se samo u Cloudflare, nikad u GitHub ili poruku.

`POSREDNIK` nije obavezan, jer aplikacija ima ugrađenog posrednika za glasovne pozive. To je adresa sa besplatnog Metered naloga, oblika `https://IME.metered.live/api/v1/turn/credentials?apiKey=…`. Preko tog posrednika idu pozivi kad se dva telefona ne mogu direktno povezati. Bez njega sve ostalo radi.

Kad je sve u redu, adresa servera u pregledaču prikazuje „Chet server radi.“

- `POST /call` `{"id": …}` posle upisa poziva
- `POST /message` `{"chat": …}` posle slanja poruke

- `GET /relay` podaci posrednika za poziv

Sve ovo traži Firebase prijavu pošiljaoca (`Authorization: Bearer …`). Server poziv ili razgovor čita u ime pošiljaoca, pa pravila baze odlučuju ko sme koga da obavesti.
