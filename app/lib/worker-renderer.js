'use strict';

const templates = require('./worker-templates.generated');
const helpers = require('./helpers');

function normalizeView(name) {
  return String(name || '')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .replace(/\.ejs$/i, '')
    .replace(/\.\./g, '');
}

function renderView(name, locals = {}) {
  const key = normalizeView(name);
  const template = templates[key];
  if (typeof template !== 'function') {
    throw new Error('Unknown precompiled FIELDER view: ' + key);
  }

  const include = (partialName, includeLocals) => {
    const merged = Object.assign({}, locals, includeLocals || {});
    return renderView(partialName, merged);
  };

  return template(locals, helpers.escapeHtml, include);
}

module.exports = { renderView, helpers };