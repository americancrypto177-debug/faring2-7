# Egyszerű Stripe backend (Render)

## Mit tud?
- Stripe Checkout (kredit csomag vásárlás)
- Webhook: checkout.session.completed -> kreditek jóváírása adatbázisban
- Automatikusan létrehozza / megtalálja a Stripe Product+Price objektumokat (NEM kell Price ID-ket kézzel írni)

## Renderen beállítandó ENV-ek (csak ennyi kell)
Kötelező:
- DATABASE_URL (Render Postgres Internal URL)
- JWT_SECRET (bármi hosszú, pl. 40+ karakter)  [csak az API aláíráshoz, ha később kell]
- CORS_ORIGINS (vesszővel: https://a-te-oldalad.hu,https://masik-oldal.hu)
- STRIPE_SECRET_KEY (sk_live_...)
- STRIPE_WEBHOOK_SECRET (whsec_...)
- SITE_FORRORANDI_URL (pl. https://forrorandi.hu/#credits)
- SITE_SZERELMESSZIVEK_URL (pl. https://szerelmesszivek.hu/#credits)

Ajánlott:
- PUBLIC_BASE_URL (pl. https://dating-2-7jsh.onrender.com)  [ha nem adod meg, a Render URL-ből próbál számolni]

## Stripe Webhook
Stripe Dashboard -> Developers -> Webhooks
Endpoint: https://<RENDER-URL>/v1/stripe/webhook
Event: checkout.session.completed

## Frontend hívások
- GET /v1/packages?site=forrorandi
- POST /v1/stripe/create-checkout  {site, userId, credits}
- GET /v1/credits?site=forrorandi&userId=abc  (teszt)

A 'site' lehet: forrorandi | szerelmesszivek
