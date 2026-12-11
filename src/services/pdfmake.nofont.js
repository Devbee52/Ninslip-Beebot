'use strict';

/**
 * Empty VFS placeholder. When pdfmake (with its bundled Roboto fonts) is
 * installed via npm, this file is not needed; the renderer falls back to
 * loading fonts from disk. Kept as a module so the require above never
 * crashes when pdfmake is absent.
 */
module.exports = Object.create(null);