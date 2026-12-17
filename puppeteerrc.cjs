const { join } = require('path');

/**
 * Keep Chrome inside the project folder (./.cache/puppeteer) so the installer
 * and the server always look in the same place, whatever user or HOME is used.
 */
module.exports = {
  cacheDirectory: join(__dirname, '.cache', 'puppeteer'),
};
