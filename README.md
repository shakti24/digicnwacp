# Puppeteer → Chrome test site

Tiny Node server. The `/run` route launches Chrome with Puppeteer, loads a URL,
and returns the page title and a screenshot. No Express, no WhatsApp libs.

## Run

    npm install
    npm start

Open http://localhost:3000 and click Run.

## Options (environment variables)

- `CHROME_PATH`  use your installed Chrome instead of Puppeteer's bundled one
- `HEADLESS=false`  show the Chrome window
- `PORT`  change the port (default 3000)

Example (Windows PowerShell):

    $env:CHROME_PATH="C:\Program Files\Google\Chrome\Application\chrome.exe"; $env:HEADLESS="false"; npm start

If this works, Puppeteer and Chrome are fine on your machine. If it fails,
the error stack is shown on the page and in the terminal.
