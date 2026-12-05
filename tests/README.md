# POS tests

Automatic tests for `pos.html` and the Supabase SQL in the folder above. They never touch the live website or the live database.

| Folder | What it checks | Needs |
| --- | --- | --- |
| `unit/` | Totals, discounts, VAT, split bill, rounding, payments, phone numbers, order numbers | nothing |
| `integration/` | The SQL from `../supabase-setup.sql` on a local Postgres: who is staff, what the public can see, order tracking, driver link, removed dishes | Postgres |
| `stress/` | Two POS screens syncing: internet drop, two staff on one order, paid orders, double tap, 50 orders at once, website order rush | Postgres |
| `e2e/` | The real POS in Chrome, desktop and tablet size: setup, login, tables, kitchen, cancel a dish, cash, card, split bill, day closing, reports | Chrome |

GitHub runs all of them on every push (`.github/workflows/tests.yml`) and shows a summary on the run page.

Run on a computer with Node 22, Postgres 16 (user `tester`, password `tester`, superuser) and Chrome:

```
cd tests
npm ci
POS_DOMAIN=almuhajer.staff POS_DB=pos_test CHROME_PATH=/usr/bin/google-chrome npm test
```
