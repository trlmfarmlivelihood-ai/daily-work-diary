/*
 * Daily Work Diary - bridge between the GitHub page and the Google Apps Script backend.
 * -------------------------------------------------------------------------------
 * Inside Google, the page calls the server with google.script.run. On GitHub Pages that
 * object does not exist, so this file creates one with the same shape:
 *   google.script.run.withSuccessHandler(fn).withFailureHandler(fn).api(token, action, data)
 * Each call is sent with fetch() to the web app's doPost(). The body is sent as text/plain,
 * so the browser makes a "simple" request (no CORS pre-check) that Apps Script accepts.
 * Only the three server functions the page uses are allowed: api, ping, visitorInfo.
 */
(function () {
  'use strict';
  var FUNCTIONS = ['api', 'ping', 'visitorInfo'];
  var counted = false;                     // the visitor counter goes up once per page load

  function apiUrl() {
    var u = String(window.DWD_API_URL || '').trim();
    if (!/^https:\/\/script\.google(usercontent)?\.com\/.+/.test(u)) return '';
    return u;
  }

  function send(fn, args) {
    var url = apiUrl();
    if (!url) return Promise.reject(new Error('The server link is not set. Open config.js on GitHub and paste the Apps Script web app link (it ends with /exec).'));
    var body = { fn: fn, args: args };
    if (fn === 'visitorInfo' && !counted) { body.visit = true; counted = true; }
    return fetch(url, {
      method: 'POST',
      redirect: 'follow',
      cache: 'no-store',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify(body)
    }).then(function (res) {
      return res.text().then(function (text) {
        var j;
        try { j = JSON.parse(text); }
        catch (e) {
          throw new Error('The server did not answer as expected (HTTP ' + res.status + '). Check that the web app is deployed with "Who has access: Anyone" and that config.js has the latest /exec link.');
        }
        if (!j || j.ok !== true) throw new Error((j && j.error) || 'Server error.');
        return j.result;
      });
    }, function (err) {
      throw new Error('Could not reach the server. Check your internet connection. (' + ((err && err.message) || err) + ')');
    });
  }

  function Runner(onOk, onFail) { this._ok = onOk; this._fail = onFail; }
  Runner.prototype.withSuccessHandler = function (h) { return new Runner(h, this._fail); };
  Runner.prototype.withFailureHandler = function (h) { return new Runner(this._ok, h); };
  Runner.prototype.withUserObject = function () { return this; };
  FUNCTIONS.forEach(function (name) {
    Runner.prototype[name] = function () {
      var args = Array.prototype.slice.call(arguments), ok = this._ok, fail = this._fail;
      send(name, args).then(
        function (r) { if (ok) ok(r); },
        function (e) { if (fail) fail(e); else if (window.console) console.error(e); }
      );
    };
  });

  if (typeof window.google === 'undefined' || !window.google.script) {
    window.google = window.google || {};
    window.google.script = { run: new Runner(null, null) };
  }
  window.DWD_ON_GITHUB = true;
})();
