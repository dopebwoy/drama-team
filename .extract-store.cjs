const fs = require('node:fs');

const pagePath = 'store.html';
let html = fs.readFileSync(pagePath, 'utf8');

const styleStart = html.indexOf('<style>');
const styleEnd = html.indexOf('</style>', styleStart);
if (styleStart < 0 || styleEnd < 0) throw new Error('store style block not found');
const css = html.slice(styleStart + '<style>'.length, styleEnd);
html = html.slice(0, styleStart) + '<link rel="stylesheet" href="./store.css">' + html.slice(styleEnd + '</style>'.length);

const analytics = html.match(/<script>\s*(window\.dataLayer[\s\S]*?)<\/script>/);
if (!analytics) throw new Error('analytics inline script not found');
const analyticsScript = analytics[1];
html = html.replace(analytics[0], '');

const appStart = html.indexOf("document.addEventListener('DOMContentLoaded', () => {");
if (appStart < 0) throw new Error('store app script not found');
const scriptStart = html.lastIndexOf('<script>', appStart);
const scriptEnd = html.indexOf('</script>', appStart);
if (scriptStart < 0 || scriptEnd < 0) throw new Error('store app script boundaries not found');
const appScript = html.slice(scriptStart + '<script>'.length, scriptEnd);

fs.writeFileSync('store.css', css, 'utf8');
fs.writeFileSync('store.js', `${analyticsScript}\r\n${appScript}`, 'utf8');
html = html.slice(0, scriptStart) + '<script defer src="./store.js"></script>' + html.slice(scriptEnd + '</script>'.length);
fs.writeFileSync(pagePath, html, 'utf8');
