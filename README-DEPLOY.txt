# ȘAH MAT — GOD MODE

## Fișiere
- `tabla.html` — interfața, cu un singur mod: GOD MODE.
- `server.cjs` — motor propriu, API și memoria jocurilor.
- `package.json` — dependențe.

## Pornire locală
1. `npm install`
2. `npm start`

## Memorie persistentă pe Render
Memoria este salvată în SQLite. Pentru ca ea să supraviețuiască redeploy-urilor/restarturilor pe Render:
1. Atașează un **Persistent Disk** serviciului web.
2. Setează Mount Path la `/var/data`.
3. Adaugă Environment Variable: `DATA_DIR=/var/data`.
4. Redeploy.

Fără Persistent Disk, fișierele locale ale unui serviciu Render pot fi efemere.

## Cum învață memoria
La terminarea unei partide, browserul trimite mutările și rezultatul la `/api/learn`.
Serverul salvează pozițiile și rezultatele mutărilor în SQLite. Pentru poziția curentă, mutările memorate sunt folosite ca prioritate de căutare la rădăcina motorului; motorul continuă să calculeze legalitatea și scorul prin căutare.

Notă: „INFINITE ELO” este numele modului, nu un rating măsurat. Acest motor nu este garantat să depășească Stockfish.
