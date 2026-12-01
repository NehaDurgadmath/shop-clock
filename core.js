/* Shop Clock - the "brain": dates, shifts, hours, Excel file. No screen code here.
   Runs in the browser and also in Node (for testing). */
(function (root) {
  'use strict';
  var Core = {};

  /* ------------------------------------------------------------ small helpers */
  function pad(n) { return (n < 10 ? '0' : '') + n; }
  Core.pad = pad;

  var KINDS = ['in', 'lunch_start', 'lunch_end', 'out'];
  var KIND_LABEL = { 'in': 'Clocked in', lunch_start: 'Started lunch', lunch_end: 'Ended lunch', out: 'Clocked out' };
  var STATE_OF = { 'in': 'working', lunch_end: 'working', lunch_start: 'lunch', out: 'out' };
  var ALLOWED = { out: ['in'], working: ['lunch_start', 'out'], lunch: ['lunch_end', 'out'] };
  Core.KINDS = KINDS; Core.KIND_LABEL = KIND_LABEL; Core.STATE_OF = STATE_OF; Core.ALLOWED = ALLOWED;

  /* A "day key" is a text like 2026-12-01 (the calendar day on the iPad's clock). */
  function parseKey(k) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(k || '');
    if (!m) return null;
    var y = +m[1], mo = +m[2], d = +m[3];
    var dt = new Date(Date.UTC(y, mo - 1, d));
    if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null;
    return { y: y, mo: mo, d: d };
  }
  Core.parseKey = parseKey;
  function keyFromParts(y, mo, d) { return y + '-' + pad(mo) + '-' + pad(d); }
  Core.keyOfDate = function (dt) { return keyFromParts(dt.getFullYear(), dt.getMonth() + 1, dt.getDate()); };
  Core.dayOf = function (ts) { return Core.keyOfDate(new Date(ts * 1000)); };
  Core.today = function () { return Core.keyOfDate(new Date()); };
  Core.addDays = function (k, n) {
    var p = parseKey(k);
    var dt = new Date(Date.UTC(p.y, p.mo - 1, p.d + n));
    return keyFromParts(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate());
  };
  Core.daysBetween = function (a, b) {
    var pa = parseKey(a), pb = parseKey(b);
    return Math.round((Date.UTC(pb.y, pb.mo - 1, pb.d) - Date.UTC(pa.y, pa.mo - 1, pa.d)) / 86400000);
  };
  Core.weekday = function (k) {            // Monday = 0 ... Sunday = 6
    var p = parseKey(k);
    return (new Date(Date.UTC(p.y, p.mo - 1, p.d)).getUTCDay() + 6) % 7;
  };
  Core.localStart = function (k) {         // first second of that day on the iPad's clock
    var p = parseKey(k);
    return Math.floor(new Date(p.y, p.mo - 1, p.d).getTime() / 1000);
  };
  Core.excelDate = function (k) { return Core.daysBetween('1899-12-30', k); };
  var MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  var DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
  Core.MONTHS = MONTHS; Core.DAYS = DAYS;
  Core.fmtDay = function (k) {
    var p = parseKey(k);
    return DAYS[Core.weekday(k)] + ' ' + p.d + ' ' + MONTHS[p.mo - 1];
  };
  Core.fmtDayLong = function (k) { return Core.fmtDay(k) + ' ' + parseKey(k).y; };

  function mt(ts) { return ts - (ts % 60); }              // whole minutes only
  Core.mt = mt;
  Core.fmtTime = function (ts) {
    var d = new Date(ts * 1000), h = d.getHours();
    return (h % 12 || 12) + ':' + pad(d.getMinutes()) + ' ' + (h < 12 ? 'am' : 'pm');
  };
  Core.fmtTime24 = function (ts) { var d = new Date(ts * 1000); return pad(d.getHours()) + ':' + pad(d.getMinutes()); };
  Core.fmtHM = function (seconds) { var m = Math.round(seconds / 60); return Math.floor(m / 60) + ':' + pad(m % 60); };
  Core.fmtDec = function (seconds) { return (seconds / 3600).toFixed(2); };
  Core.secsOfDay = function (ts) { var d = new Date(mt(ts) * 1000); return d.getHours() * 3600 + d.getMinutes() * 60; };
  Core.toLocalInput = function (ts) {     // for the date-and-time box
    var d = new Date(ts * 1000);
    return keyFromParts(d.getFullYear(), d.getMonth() + 1, d.getDate()) + 'T' + pad(d.getHours()) + ':' + pad(d.getMinutes());
  };
  Core.parseLocalInput = function (text) {
    var m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec((text || '').trim());
    if (!m) return null;
    var d = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]);
    if (isNaN(d.getTime()) || d.getMonth() !== +m[2] - 1) return null;
    return Math.floor(d.getTime() / 1000);
  };

  /* Fortnights: (first day, last day) of the pay period that holds day d. back=1 is the one before. */
  Core.payPeriod = function (payStart, d, back) {
    var start0 = parseKey(payStart) ? payStart : '2026-08-10';
    var n = Math.floor(Core.daysBetween(start0, d) / 14) - (back || 0);
    var start = Core.addDays(start0, 14 * n);
    return [start, Core.addDays(start, 13)];
  };

  /* ------------------------------------------------------------ who is in / out */
  /* stale = still shown as "in" but the last tap is over 18 hours old (they forgot to clock out). */
  Core.STALE_SECONDS = 18 * 3600;
  Core.currentState = function (db, uid, nowTs) {
    var last = null;
    for (var i = 0; i < db.events.length; i++) {
      var e = db.events[i];
      if (e.uid !== uid) continue;
      if (!last || e.ts > last.ts || (e.ts === last.ts && e.id > last.id)) last = e;
    }
    if (!last) return { state: 'out', ts: null, stale: false };
    var state = STATE_OF[last.kind] || 'out';
    var now = nowTs || Math.floor(Date.now() / 1000);
    return { state: state, ts: last.ts, stale: state !== 'out' && now - last.ts > Core.STALE_SECONDS };
  };

  /* ------------------------------------------------------------ shifts and hours */
  Core.buildShifts = function (events, nowTs) {
    var shifts = [];
    var cur = null;
    function start(first) {
      return { 'in': first, out: null, lunches: [], open_lunch: null, events: [], flags: [] };
    }
    function finish(sh, last) {
      var s = 0;
      for (var i = 0; i < sh.lunches.length; i++) s += mt(sh.lunches[i][1]) - mt(sh.lunches[i][0]);
      sh.lunch_seconds = s;
      if (sh['in'] === null) sh.flags.push('No clock-in');
      if (sh['in'] !== null && sh.out === null) {
        if (last && nowTs - sh['in'] < 20 * 3600) {
          sh.status = 'in_progress';
          sh.work_seconds = null;
          sh.day = Core.dayOf(sh['in']);
          return sh;
        }
        sh.flags.push('No clock-out');
      }
      var work = null;
      if (sh['in'] !== null && sh.out !== null) {
        work = (mt(sh.out) - mt(sh['in'])) - sh.lunch_seconds;
        if (work < 0) { sh.flags.push('Times are out of order'); work = null; }
      }
      sh.work_seconds = work;
      sh.status = sh.flags.length ? 'problem' : 'ok';
      var first = sh['in'] !== null ? sh['in'] : (sh.events.length ? sh.events[0].ts : nowTs);
      sh.day = Core.dayOf(first);
      return sh;
    }
    for (var n = 0; n < events.length; n++) {
      var e = events[n], ts = e.ts, k = e.kind, sh = cur;
      if (k === 'in') {
        if (sh !== null) {
          if (sh.open_lunch !== null) sh.flags.push('Lunch not ended');
          if (sh['in'] !== null) sh.flags.push('No clock-out');
          shifts.push(finish(sh, false));
        }
        sh = cur = start(ts);
        sh.events.push(e);
      } else {
        if (sh === null) sh = cur = start(null);
        sh.events.push(e);
        if (k === 'lunch_start') {
          if (sh.open_lunch !== null) sh.flags.push('Two lunch starts in a row');
          else sh.open_lunch = ts;
        } else if (k === 'lunch_end') {
          if (sh.open_lunch === null) sh.flags.push('Lunch ended but never started');
          else { sh.lunches.push([sh.open_lunch, ts]); sh.open_lunch = null; }
        } else if (k === 'out') {
          if (sh.open_lunch !== null) {
            sh.flags.push('Lunch not ended');
            sh.lunches.push([sh.open_lunch, ts]);
            sh.open_lunch = null;
          }
          sh.out = ts;
          shifts.push(finish(sh, false));
          cur = null;
        }
      }
    }
    if (cur !== null) {
      var c = cur;
      if (c.open_lunch !== null && c['in'] !== null && nowTs - c['in'] < 20 * 3600) c.on_lunch = true;
      shifts.push(finish(c, true));
    }
    return shifts;
  };

  /* Hours per person for shifts that started between two days (inclusive). */
  Core.timesheet = function (db, dFrom, dTo, opts) {
    opts = opts || {};
    var now = opts.now || Math.floor(Date.now() / 1000);
    var lo = Core.localStart(dFrom) - 86400;
    var hi = Core.localStart(Core.addDays(dTo, 1)) + 2 * 86400;
    var byUser = {};
    db.events.forEach(function (e) {
      if (e.ts < lo || e.ts >= hi) return;
      if (opts.userId && e.uid !== opts.userId) return;
      (byUser[e.uid] = byUser[e.uid] || []).push(e);
    });
    var people = {};
    if (opts.includeAll) {
      db.users.forEach(function (u) {
        if (u.role === 'staff' && u.active && (!opts.userId || u.id === opts.userId)) people[u.id] = u;
      });
    }
    Object.keys(byUser).forEach(function (uid) {
      uid = +uid;
      if (!people[uid]) {
        var u = db.users.filter(function (x) { return x.id === uid; })[0];
        if (u) people[uid] = u;
      }
    });
    var out = [];
    Object.keys(people).forEach(function (uid) {
      uid = +uid;
      var evs = (byUser[uid] || []).slice().sort(function (a, b) { return a.ts - b.ts || a.id - b.id; });
      var shifts = Core.buildShifts(evs, now).filter(function (s) { return s.day >= dFrom && s.day <= dTo; });
      shifts.sort(function (a, b) { return a.day < b.day ? -1 : a.day > b.day ? 1 : (a['in'] || 0) - (b['in'] || 0); });
      var work = 0, lunch = 0, days = {}, problems = 0;
      shifts.forEach(function (s) {
        work += s.work_seconds || 0;
        if (s.status !== 'in_progress') lunch += s.lunch_seconds;
        if (s.work_seconds) days[s.day] = true;
        if (s.status === 'problem') problems++;
      });
      out.push({ user: people[uid], shifts: shifts, work_seconds: work, lunch_seconds: lunch,
                 days: Object.keys(days).length, problems: problems });
    });
    out.sort(function (a, b) {
      var x = a.user.name.toLowerCase(), y = b.user.name.toLowerCase();
      return x < y ? -1 : x > y ? 1 : 0;
    });
    return out;
  };

  /* All of one person's shifts that started on one date -> what goes in the Excel row. */
  Core.summariseDay = function (shifts) {
    shifts = shifts.slice().sort(function (a, b) {
      var ka = a['in'] ? a['in'] : (a.events.length ? a.events[0].ts : 0);
      var kb = b['in'] ? b['in'] : (b.events.length ? b.events[0].ts : 0);
      return ka - kb;
    });
    var flags = [];
    shifts.forEach(function (s) {
      s.flags.forEach(function (f) { flags.push(f); });
      if (s.status === 'in_progress') flags.push('Still clocked in');
    });
    var seen = {};
    flags = flags.filter(function (f) { if (seen[f]) return false; seen[f] = 1; return true; });
    var row = { flags: flags, ok: false, start: null, finish: null, problem_text: null,
                break_min: null, total_min: null, after_hours: null };
    var firstIn = shifts[0]['in'];
    var lastOut = shifts[shifts.length - 1].out;
    if (firstIn) row.start = Core.secsOfDay(firstIn) / 86400.0;
    if (shifts[shifts.length - 1].status === 'in_progress') row.problem_text = 'Still in';
    else if (!firstIn) row.problem_text = 'No clock-in';
    else if (!lastOut || shifts.some(function (s) { return s.out === null; })) row.problem_text = 'No clock-out';
    else if (shifts.some(function (s) { return s.work_seconds === null; })) row.problem_text = 'Check times';
    else if (mt(lastOut) - mt(firstIn) >= 86400) row.problem_text = 'Check times';
    if (row.problem_text) return row;
    var lunchMin = 0;
    shifts.forEach(function (s) { lunchMin += s.lunch_seconds; });
    lunchMin = Math.floor(lunchMin / 60);
    var gapMin = 0;
    for (var i = 0; i + 1 < shifts.length; i++) {
      gapMin += Math.max(0, Math.floor((mt(shifts[i + 1]['in']) - mt(shifts[i].out)) / 60));
    }
    row.ok = true;
    row.finish = Core.secsOfDay(lastOut) / 86400.0;
    row.total_min = Math.floor((mt(lastOut) - mt(firstIn)) / 60);
    row.break_min = lunchMin + gapMin;
    var ws = 0;
    shifts.forEach(function (s) { ws += s.work_seconds; });
    row.after_hours = Math.round(ws / 3600.0 * 10000) / 10000;
    return row;
  };

  /* ------------------------------------------------------------ a tiny .xlsx writer */
  function xmlEscape(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
  function xmlAttr(s) { return xmlEscape(s).replace(/"/g, '&quot;'); }
  function cleanText(s) { return String(s).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g, ''); }
  function colLetter(n) {
    var s = '';
    while (n) { var r = (n - 1) % 26; n = Math.floor((n - 1) / 26); s = String.fromCharCode(65 + r) + s; }
    return s;
  }
  function ref(row, col) { return colLetter(col) + row; }
  Core.colLetter = colLetter; Core.ref = ref;

  function Formula(text, cached) { this.text = text.replace(/^=+/, ''); this.cached = cached === undefined ? '' : cached; }
  Core.Formula = Formula;

  function Sheet(name) {
    this.name = name.slice(0, 31);
    this.cells = {};          // "row,col" -> [value, style]
    this.merges = [];
    this.colWidths = {};
    this.rowHeights = {};
    this.freeze = null;
    this.landscape = true;
  }
  Sheet.prototype.set = function (row, col, value, style) { this.cells[row + ',' + col] = [value, style || 0]; };
  Sheet.prototype.merge = function (r1, c1, r2, c2) { this.merges.push(ref(r1, c1) + ':' + ref(r2, c2)); };

  function cellXml(row, col, value, style) {
    var r = ref(row, col);
    var s = style ? ' s="' + style + '"' : '';
    if (value === null || value === undefined || value === '') return '<c r="' + r + '"' + s + '/>';
    if (value instanceof Formula) {
      var c = value.cached;
      if (typeof c === 'string') {
        return '<c r="' + r + '"' + s + ' t="str"><f>' + xmlEscape(value.text) + '</f><v>' + xmlEscape(c) + '</v></c>';
      }
      return '<c r="' + r + '"' + s + '><f>' + xmlEscape(value.text) + '</f><v>' +
        (c === null ? '' : String(+c)) + '</v></c>';
    }
    if (typeof value === 'boolean') return '<c r="' + r + '"' + s + ' t="b"><v>' + (value ? 1 : 0) + '</v></c>';
    if (typeof value === 'number') return '<c r="' + r + '"' + s + '><v>' + String(value) + '</v></c>';
    if (typeof value === 'object' && value.date) return '<c r="' + r + '"' + s + '><v>' + Core.excelDate(value.date) + '</v></c>';
    return '<c r="' + r + '"' + s + ' t="inlineStr"><is><t xml:space="preserve">' + xmlEscape(cleanText(value)) + '</t></is></c>';
  }

  Sheet.prototype.xml = function () {
    var rows = {}, maxRow = 1, maxCol = 1, self = this;
    Object.keys(this.cells).forEach(function (key) {
      var p = key.split(','), r = +p[0], c = +p[1];
      (rows[r] = rows[r] || []).push([c, self.cells[key][0], self.cells[key][1]]);
      if (r > maxRow) maxRow = r;
      if (c > maxCol) maxCol = c;
    });
    var out = ['<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
      '<sheetPr><pageSetUpPr fitToPage="1"/></sheetPr>' +
      '<dimension ref="A1:' + ref(maxRow, maxCol) + '"/>'];
    var pane = '';
    if (this.freeze) {
      var fr = this.freeze[0], fc = this.freeze[1];
      if (fc > 1) {
        pane = '<pane xSplit="' + (fc - 1) + '" ySplit="' + (fr - 1) + '" topLeftCell="' + ref(fr, fc) +
          '" activePane="bottomRight" state="frozen"/>' +
          '<selection pane="topRight"/><selection pane="bottomLeft"/><selection pane="bottomRight"/>';
      } else {
        pane = '<pane ySplit="' + (fr - 1) + '" topLeftCell="' + ref(fr, fc) +
          '" activePane="bottomLeft" state="frozen"/><selection pane="bottomLeft"/>';
      }
    }
    out.push('<sheetViews><sheetView workbookViewId="0" showGridLines="0">' + pane + '</sheetView></sheetViews>');
    out.push('<sheetFormatPr defaultRowHeight="15"/>');
    var wcols = Object.keys(this.colWidths).map(Number).sort(function (a, b) { return a - b; });
    if (wcols.length) {
      out.push('<cols>' + wcols.map(function (c) {
        return '<col min="' + c + '" max="' + c + '" width="' + self.colWidths[c] + '" customWidth="1"/>';
      }).join('') + '</cols>');
    }
    out.push('<sheetData>');
    for (var r = 1; r <= maxRow; r++) {
      var cells = (rows[r] || []).sort(function (a, b) { return a[0] - b[0]; });
      var ht = this.rowHeights[r] !== undefined ? ' ht="' + this.rowHeights[r] + '" customHeight="1"' : '';
      out.push('<row r="' + r + '"' + ht + '>' + cells.map(function (x) { return cellXml(r, x[0], x[1], x[2]); }).join('') + '</row>');
    }
    out.push('</sheetData>');
    if (this.merges.length) {
      out.push('<mergeCells count="' + this.merges.length + '">' +
        this.merges.map(function (m) { return '<mergeCell ref="' + m + '"/>'; }).join('') + '</mergeCells>');
    }
    out.push('<pageMargins left="0.4" right="0.4" top="0.5" bottom="0.5" header="0.3" footer="0.3"/>');
    out.push('<pageSetup paperSize="9" orientation="' + (this.landscape ? 'landscape' : 'portrait') +
      '" fitToWidth="1" fitToHeight="0"/>');
    out.push('</worksheet>');
    return out.join('');
  };

  function Workbook(sheetName) {
    this.sheets = [new Sheet(sheetName || 'Sheet1')];
    this._fonts = ['<font><sz val="11"/><name val="Calibri"/></font>'];
    this._fills = ['<fill><patternFill patternType="none"/></fill>', '<fill><patternFill patternType="gray125"/></fill>'];
    this._borders = ['<border><left/><right/><top/><bottom/><diagonal/></border>'];
    this._numfmts = [];       // [code, id]
    this._xfs = ['<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>'];
    this._cache = {};
  }
  Workbook.prototype.add = function (lst, xml) {
    var i = lst.indexOf(xml);
    if (i >= 0) return i;
    lst.push(xml);
    return lst.length - 1;
  };
  Workbook.prototype.style = function (o) {
    o = o || {};
    var bold = !!o.bold, italic = !!o.italic, size = o.size || 11, color = o.color || null, fill = o.fill || null;
    var border = !!o.border, halign = o.halign || null, valign = o.valign || 'center', numfmt = o.numfmt || null;
    var wrap = !!o.wrap, shrink = !!o.shrink;
    var key = JSON.stringify([bold, italic, size, color, fill, border, halign, valign, numfmt, wrap, shrink]);
    if (this._cache[key] !== undefined) return this._cache[key];
    var font = '<font>' + (bold ? '<b/>' : '') + (italic ? '<i/>' : '') + '<sz val="' + size + '"/>' +
      (color ? '<color rgb="FF' + color + '"/>' : '') + '<name val="Calibri"/></font>';
    var fontId = this.add(this._fonts, font);
    var fillId = 0;
    if (fill) {
      fillId = this.add(this._fills, '<fill><patternFill patternType="solid"><fgColor rgb="FF' + fill +
        '"/><bgColor indexed="64"/></patternFill></fill>');
    }
    var borderId = 0;
    if (border) {
      var side = function (s) { return '<' + s + ' style="thin"><color rgb="FF000000"/></' + s + '>'; };
      borderId = this.add(this._borders, '<border>' + ['left', 'right', 'top', 'bottom'].map(side).join('') + '</border>');
    }
    var fmtId = 0;
    var builtin = { 'General': 0, '0': 1, '0.00': 2 };
    if (numfmt && builtin[numfmt] !== undefined) fmtId = builtin[numfmt];
    else if (numfmt) {
      var found = this._numfmts.filter(function (x) { return x[0] === numfmt; })[0];
      if (!found) { found = [numfmt, 164 + this._numfmts.length]; this._numfmts.push(found); }
      fmtId = found[1];
    }
    var align = '<alignment' + (halign ? ' horizontal="' + halign + '"' : '') + ' vertical="' + valign + '"' +
      (wrap ? ' wrapText="1"' : '') + (shrink ? ' shrinkToFit="1"' : '') + '/>';
    this._xfs.push('<xf numFmtId="' + fmtId + '" fontId="' + fontId + '" fillId="' + fillId + '" borderId="' + borderId +
      '" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1">' + align + '</xf>');
    this._cache[key] = this._xfs.length - 1;
    return this._cache[key];
  };
  ['set', 'merge'].forEach(function (m) {
    Workbook.prototype[m] = function () { var s = this.sheets[0]; return s[m].apply(s, arguments); };
  });
  Object.defineProperty(Workbook.prototype, 'colWidths', { get: function () { return this.sheets[0].colWidths; } });
  Object.defineProperty(Workbook.prototype, 'rowHeights', { get: function () { return this.sheets[0].rowHeights; } });
  Object.defineProperty(Workbook.prototype, 'freeze', {
    get: function () { return this.sheets[0].freeze; }, set: function (v) { this.sheets[0].freeze = v; }
  });

  Workbook.prototype.toBytes = function () {
    var self = this;
    var numfmts = '';
    if (this._numfmts.length) {
      numfmts = '<numFmts count="' + this._numfmts.length + '">' + this._numfmts.map(function (x) {
        return '<numFmt numFmtId="' + x[1] + '" formatCode="' + xmlAttr(x[0]) + '"/>';
      }).join('') + '</numFmts>';
    }
    var styles = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
      numfmts + '<fonts count="' + this._fonts.length + '">' + this._fonts.join('') + '</fonts>' +
      '<fills count="' + this._fills.length + '">' + this._fills.join('') + '</fills>' +
      '<borders count="' + this._borders.length + '">' + this._borders.join('') + '</borders>' +
      '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
      '<cellXfs count="' + this._xfs.length + '">' + this._xfs.join('') + '</cellXfs>' +
      '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>';
    var n = this.sheets.length;
    var workbook = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ' +
      'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>' +
      this.sheets.map(function (s, i) {
        return '<sheet name="' + xmlAttr(s.name) + '" sheetId="' + (i + 1) + '" r:id="rId' + (i + 1) + '"/>';
      }).join('') + '</sheets><calcPr calcId="191029" fullCalcOnLoad="1"/></workbook>';
    var rels = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      this.sheets.map(function (s, i) {
        return '<Relationship Id="rId' + (i + 1) + '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet' + (i + 1) + '.xml"/>';
      }).join('') +
      '<Relationship Id="rId' + (n + 1) + '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>';
    var rootRels = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>';
    var types = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
      this.sheets.map(function (s, i) {
        return '<Override PartName="/xl/worksheets/sheet' + (i + 1) + '.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>';
      }).join('') +
      '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>';
    var files = [
      { name: '[Content_Types].xml', text: types },
      { name: '_rels/.rels', text: rootRels },
      { name: 'xl/workbook.xml', text: workbook },
      { name: 'xl/_rels/workbook.xml.rels', text: rels },
      { name: 'xl/styles.xml', text: styles }
    ];
    this.sheets.forEach(function (s, i) { files.push({ name: 'xl/worksheets/sheet' + (i + 1) + '.xml', text: s.xml() }); });
    void self;
    return Core.zipStore(files);
  };

  /* ------------------------------------------------------------ zip (stored, no compression) */
  var CRC_TABLE = null;
  function crc32(bytes) {
    if (!CRC_TABLE) {
      CRC_TABLE = new Uint32Array(256);
      for (var n = 0; n < 256; n++) {
        var c = n;
        for (var k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
        CRC_TABLE[n] = c >>> 0;
      }
    }
    var crc = 0xFFFFFFFF;
    for (var i = 0; i < bytes.length; i++) crc = CRC_TABLE[(crc ^ bytes[i]) & 0xFF] ^ (crc >>> 8);
    return (crc ^ 0xFFFFFFFF) >>> 0;
  }
  Core.crc32 = crc32;
  function utf8(s) {
    if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(s);
    return new Uint8Array(Buffer.from(s, 'utf8'));
  }
  Core.zipStore = function (files) {
    var now = new Date();
    var dosTime = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
    var dosDate = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
    var parts = [], central = [], offset = 0;
    function u16(v) { return [v & 255, (v >>> 8) & 255]; }
    function u32(v) { return [v & 255, (v >>> 8) & 255, (v >>> 16) & 255, (v >>> 24) & 255]; }
    files.forEach(function (f) {
      var name = utf8(f.name), data = f.data || utf8(f.text), crc = crc32(data);
      var local = [].concat(u32(0x04034b50), u16(20), u16(0x0800), u16(0), u16(dosTime), u16(dosDate),
        u32(crc), u32(data.length), u32(data.length), u16(name.length), u16(0));
      parts.push(new Uint8Array(local), name, data);
      central.push({ name: name, head: [].concat(u32(0x02014b50), u16(20), u16(20), u16(0x0800), u16(0), u16(dosTime),
        u16(dosDate), u32(crc), u32(data.length), u32(data.length), u16(name.length), u16(0), u16(0), u16(0), u16(0),
        u32(0), u32(offset)) });
      offset += local.length + name.length + data.length;
    });
    var cdStart = offset, cdSize = 0;
    central.forEach(function (c) {
      parts.push(new Uint8Array(c.head), c.name);
      cdSize += c.head.length + c.name.length;
    });
    parts.push(new Uint8Array([].concat(u32(0x06054b50), u16(0), u16(0), u16(files.length), u16(files.length),
      u32(cdSize), u32(cdStart), u16(0))));
    var total = 0;
    parts.forEach(function (p) { total += p.length; });
    var out = new Uint8Array(total), pos = 0;
    parts.forEach(function (p) { out.set(p, pos); pos += p.length; });
    return out;
  };

  /* ------------------------------------------------------------ the hours sheet, in Neha's layout */
  var NAME_COLOURS = ['FFC000', 'F4B183', 'FBE5D6'];
  var BLUE = '5B9BD5', YELLOW = 'FFFF00', GREY = 'D9D9D9', GREEN = '92D050', RED = 'C00000';
  var BLOCK = 5;
  var TIME_FMT = 'h:mm AM/PM';
  var DATE_FMT = 'dddd, d mmmm yyyy';

  /* groups = Core.timesheet(...) sorted the way the columns should go. Returns the .xlsx bytes. */
  Core.hoursWorkbook = function (groups, dFrom, dTo) {
    var pf = parseKey(dFrom), pt = parseKey(dTo);
    function label(k, p) { return p.d + ' ' + MONTHS[p.mo - 1]; }
    var wb = new Workbook(label(dFrom, pf) + ' - ' + label(dTo, pt) + ' ' + pt.y);
    var S = function (o) { return wb.style(o); };
    var days = [];
    for (var i = 0; i <= Core.daysBetween(dFrom, dTo); i++) days.push(Core.addDays(dFrom, i));
    var firstRow = 3, lastRow = firstRow + days.length - 1, totalRow = lastRow + 1;
    var notesCol = 2 + BLOCK * groups.length;

    wb.set(2, 1, 'Date', S({ bold: true, size: 12, fill: BLUE, border: true, halign: 'center' }));
    wb.set(1, 1, '', S({ border: true }));
    wb.colWidths[1] = 40;
    wb.rowHeights[1] = 21;
    wb.rowHeights[2] = 21;
    groups.forEach(function (g, gi) {
      var c0 = 2 + gi * BLOCK;
      var colour = NAME_COLOURS[gi % NAME_COLOURS.length];
      for (var k = 0; k < BLOCK; k++) {
        wb.set(1, c0 + k, k === 0 ? g.user.name : '', S({ bold: true, size: 12, fill: colour, border: true, halign: 'center' }));
      }
      wb.merge(1, c0, 1, c0 + BLOCK - 1);
      [['Start', BLUE], ['Finish', BLUE], ['Total Hours', BLUE], ['Break', YELLOW], ['After break', YELLOW]].forEach(function (x, k) {
        wb.set(2, c0 + k, x[0], S({ bold: true, fill: x[1], border: true, halign: 'center' }));
      });
      [11, 11, 12, 10, 12].forEach(function (w, k) { wb.colWidths[c0 + k] = w; });
    });
    wb.set(2, notesCol, 'Notes', S({ bold: true, fill: GREY, border: true, halign: 'center' }));
    wb.colWidths[notesCol] = 44;

    var perPerson = groups.map(function (g) {
      var byDay = {};
      g.shifts.forEach(function (s) { (byDay[s.day] = byDay[s.day] || []).push(s); });
      var o = {};
      Object.keys(byDay).forEach(function (d) { o[d] = Core.summariseDay(byDay[d]); });
      return o;
    });

    var totals = groups.map(function () { return 0; });
    days.forEach(function (d, i) {
      var r = firstRow + i;
      var sunday = Core.weekday(d) === 6;
      wb.rowHeights[r] = 21;
      wb.set(r, 1, { date: d }, S({ bold: true, size: 12, border: true, numfmt: DATE_FMT, halign: 'left', shrink: true }));
      var notes = [];
      groups.forEach(function (g, gi) {
        var c0 = 2 + gi * BLOCK;
        var fill = sunday ? GREY : null;
        var cs = function (o) { o = o || {}; o.border = true; o.fill = fill; o.halign = 'center'; return S(o); };
        var day = perPerson[gi][d];
        var start = null, finish = null, brk = null;
        var totalF = new Formula('IF(AND(ISNUMBER(' + ref(r, c0) + '),ISNUMBER(' + ref(r, c0 + 1) + ')),MOD(' +
          ref(r, c0 + 1) + '-' + ref(r, c0) + ',1),"")', '');
        var afterF = new Formula('IF(ISNUMBER(' + ref(r, c0 + 2) + '),ROUND(' + ref(r, c0 + 2) + '*24-N(' +
          ref(r, c0 + 3) + ')/60,4),"")', '');
        var finishStyle = cs({ numfmt: TIME_FMT });
        if (day) {
          start = day.start;
          if (day.ok) {
            finish = day.finish;
            brk = day.break_min ? day.break_min : 'no break';
            totalF.cached = day.total_min / 1440.0;
            afterF.cached = day.after_hours;
            totals[gi] += day.after_hours;
          } else {
            finish = day.problem_text;
            finishStyle = cs({ bold: true, color: RED });
          }
          if (day.flags.length) notes.push(g.user.name + ': ' + day.flags.join(', '));
        }
        wb.set(r, c0, start, cs({ numfmt: TIME_FMT }));
        wb.set(r, c0 + 1, finish, finishStyle);
        wb.set(r, c0 + 2, totalF, cs({ numfmt: '[h]:mm' }));
        wb.set(r, c0 + 3, brk, cs({ numfmt: '0" min"' }));
        wb.set(r, c0 + 4, afterF, cs({ numfmt: '0.00', bold: true }));
      });
      wb.set(r, notesCol, notes.join('; '), S({ border: true, color: RED, fill: sunday ? GREY : null }));
    });

    wb.rowHeights[totalRow] = 21;
    wb.set(totalRow, 1, 'TOTAL', S({ bold: true, size: 12, fill: GREEN, border: true, halign: 'center' }));
    groups.forEach(function (g, gi) {
      var c0 = 2 + gi * BLOCK;
      for (var k = 0; k < BLOCK; k++) wb.set(totalRow, c0 + k, '', S({ fill: GREEN, border: true }));
      var col = colLetter(c0 + 4);
      wb.set(totalRow, c0 + 4,
        new Formula('SUM(' + col + firstRow + ':' + col + lastRow + ')', Math.round(totals[gi] * 10000) / 10000),
        S({ bold: true, size: 12, fill: GREEN, border: true, halign: 'center', numfmt: '0.00' }));
    });
    wb.set(totalRow, notesCol, '', S({ fill: GREEN, border: true }));

    var note = S({ italic: true, color: '595959' });
    wb.set(totalRow + 2, 1, 'Break = the lunch each person tapped, plus any time clocked out between shifts. ' +
      'If no lunch was tapped it says "no break" and nothing is taken off.', note);
    wb.set(totalRow + 3, 1, 'Times are exact to the minute (no rounding). Red = needs checking: fix it in the app ' +
      '(Fix tab), then download again.', note);
    wb.freeze = [firstRow, 2];
    return wb.toBytes();
  };

  /* ------------------------------------------------------------ backup file checks */
  Core.checkBackup = function (obj) {
    if (!obj || obj.app !== 'shop-clock-ipad' || !obj.db) throw new Error('This is not a Shop Clock backup file.');
    var db = obj.db;
    if (!Array.isArray(db.users) || !Array.isArray(db.events) || !Array.isArray(db.audit)) throw new Error('This backup file looks damaged.');
    var ids = {};
    db.users.forEach(function (u) {
      if (typeof u.id !== 'number' || typeof u.login !== 'string' || typeof u.name !== 'string' ||
          typeof u.hash !== 'string' || typeof u.salt !== 'string' || (u.role !== 'staff' && u.role !== 'admin')) {
        throw new Error('A person in this backup looks damaged.');
      }
      ids[u.id] = true;
    });
    db.events.forEach(function (e) {
      if (typeof e.id !== 'number' || !ids[e.uid] || KINDS.indexOf(e.kind) < 0 || typeof e.ts !== 'number') {
        throw new Error('An entry in this backup looks damaged.');
      }
    });
    if (!db.users.some(function (u) { return u.role === 'admin' && u.active; })) throw new Error('This backup has no manager login.');
    return db;
  };

  if (typeof module !== 'undefined' && module.exports) module.exports = Core;
  else root.Core = Core;
})(typeof window !== 'undefined' ? window : this);
