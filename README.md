# dnkq Pickleball Facility Management

dnkq is a web app for managing pickleball reservations, OpenPlay sessions, player orders, inventory, and player inquiries. Use the steps below to run it and try both the player and owner features.

## 1. Start the website

You need Node.js and XAMPP (or another MySQL/MariaDB server).

**Quick start:** double-click `start-presentation.bat`. It starts XAMPP MySQL, launches the app, and opens <http://localhost:3000>. If XAMPP is installed somewhere other than `C:\xampp`, start MySQL from the XAMPP Control Panel first.

**Or start it manually:**

1. Start **MySQL** in the XAMPP Control Panel. Apache is not needed to run the app.
2. Open PowerShell in this project folder and run:

   ```powershell
   npm.cmd install
   npm.cmd start
   ```

   Install dependencies only the first time. Use `npm.cmd` in PowerShell; `npm` may be blocked by Windows script policy.
3. Open <http://localhost:3000>. Keep the server window and MySQL running while using the app. Press `Ctrl+C` in the server window to stop the app.

The app creates the `dnkq` database and its tables automatically. The default local MySQL settings are in `.env.example`. If yours are different, copy it to `.env` and update the connection values before starting the app:

```powershell
Copy-Item .env.example .env
```

Check <http://localhost:3000/api/health>. For shared, persistent data, the response should show `"database":true`. Without MySQL, the app can use browser storage instead; that data is not shared between users or browsers.

## 2. Sign in

The first screen has **Log in** and **Register** tabs. Use a demo account to explore, or register a player account. New passwords need at least 8 characters, one uppercase letter, one number, and one special character. Contact numbers must be 11 digits and start with `09`.

| Role | Username | Password |
|---|---|---|
| Owner | `owner` | `owner123` |
| Player | `player01` | `Player01!` |
| Other demo players | `player02`–`player08` | `Player02!`–`Player08!` respectively |

These are demo credentials only. Do not use them for real accounts.

## 3. Try the player features

Sign in as `player01` and use the menu:

- **Dashboard:** See your activity, spending, and upcoming sessions.
- **Reserve court:** Choose a date and reserve the whole court for the day. A booked date is unavailable.
- **OpenPlay:** Choose today or tomorrow and join a four-hour session at 6–10 AM, 1–5 PM, or 6–10 PM for ₱100. Sessions have up to eight players. You can leave before the session starts.
- **Order & rent:** Add available drinks or equipment to your order and submit it. Check its status under **My records**.
- **My records:** Review bookings and orders; cancel an eligible booking or pending order.
- **Contact Us:** Send an inquiry or suggestion to the owner. Your account details are attached automatically.
- **Profile:** Update your name, contact number, or password. Add an optional description of up to 280 characters, or leave it blank; click **Save changes**.

To try a player action while signed in as owner, click **Log out** and sign in with a player account. The same browser has one active account at a time.

## 4. Try the owner features

Log out, then sign in as `owner`:

- **Dashboard:** Review activity and revenue. Hover over the chart to see values for a date.
- **Players:** Search players and view their activity.
- **Reservations:** Review or cancel player bookings.
- **OpenPlay:** Manage sessions and record match results. A full eight-player session generates a balanced doubles schedule.
- **Orders:** Review orders and mark pending orders as received.
- **Inventory & rates:** Add, edit, or remove items; update the hourly court rate. New rates apply to new reservations.
- **Inquiries:** Read player messages. Refresh the list if a message was just submitted.
- **Profile:** Update owner details and the optional profile description.

For a simple presentation, show the owner dashboard first, then log out and demonstrate a player booking, OpenPlay join, order, or inquiry. Sign back in as owner to show the related record.

## 5. View the database (optional)

With XAMPP, start Apache if you want to open phpMyAdmin at <http://localhost/phpmyadmin>. Select the `dnkq` database. Or use a MySQL client and run:

```sql
SELECT * FROM users;
SELECT * FROM inquiries;
SELECT * FROM bookings;
SELECT * FROM orders;
SELECT * FROM order_items;
SELECT * FROM items;
SELECT * FROM openplays;
SELECT * FROM openplay_players;
SELECT * FROM settings;
```

These are readable tables synchronized from the app's saved state. `app_state` is the authoritative data; avoid editing the readable tables directly because app saves can overwrite them. The `users` table does not contain passwords.

## Demo data

A fresh database is seeded with players, reservations, orders, inventory, and completed and upcoming OpenPlay sessions. This gives both dashboards records to display. Existing data is retained when you restart the app.

Automatic demo-data generation stops on December 3, 2026 (Philippine time). Existing saved records remain available; a fresh installation after that date starts with the owner, player accounts, and inventory only.
