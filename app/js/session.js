/* 登录态显示 + 退出
 * 在顶栏右侧插入「当前用户 / 退出」，不依赖 app.js。
 */
(function () {
  var right = document.querySelector('.nav-actions') || document.querySelector('.nav-right');
  if (!right) return;

  var box = document.createElement('span');
  box.id = 'whoami';
  box.style.cssText = 'display:inline-flex;align-items:center;gap:8px;font-size:12px;color:var(--ink-2);margin-right:4px;';
  right.insertBefore(box, right.firstChild);

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  fetch('/api/auth/me', { credentials: 'same-origin' })
    .then(function (r) { return r.json(); })
    .then(function (d) {
      if (!d || !d.ok || !d.user) { location.href = '/login.html'; return; }
      var u = d.user;
      if (u.guest) {
        box.innerHTML =
          '<span style="color:var(--ink-3)">模式</span>' +
          '<b style="font-weight:500;color:var(--ink)">' + esc(u.displayName || '本地免库预览') + '</b>';
        return;
      }
      var label = u.role === 'enterprise'
        ? (u.companyName || '企业账号')
        : (u.displayName || '个人账号');
      var tag = u.role === 'enterprise' ? '企业' : '个人';

      box.innerHTML =
        '<span style="color:var(--ink-3)">' + tag + '</span>' +
        '<b style="font-weight:500;color:var(--ink)">' + esc(label) + '</b>' +
        '<button class="btn btn-quiet btn-sm" id="btnLogout" type="button">退出</button>';

      document.getElementById('btnLogout').onclick = function () {
        fetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin' })
          .then(function () { location.href = '/login.html'; })
          .catch(function () { location.href = '/login.html'; });
      };
    })
    .catch(function () { /* 网络异常时不打断主页面 */ });
})();
