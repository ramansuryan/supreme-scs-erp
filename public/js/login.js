(function () {
  const form = document.getElementById('loginForm');
  const password = document.getElementById('passwordInput');
  const toggle = document.getElementById('passwordToggle');
  const reset = document.getElementById('passwordReset');
  const submit = document.getElementById('loginSubmit');
  const success = document.getElementById('loginSuccess');
  const dashboard = document.getElementById('dashboardButton');
  const confetti = document.getElementById('confetti');
  let redirectUrl = '/';

  if (!form) return;

  toggle.addEventListener('click', () => {
    const show = password.type === 'password';
    password.type = show ? 'text' : 'password';
    toggle.innerHTML = show ? '<i class="bi bi-eye"></i>' : '<i class="bi bi-eye-slash"></i>';
    toggle.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
  });

  reset.addEventListener('click', () => {
    const current = form.elements.username.value.trim();
    if (!current) {
      form.elements.username.focus();
      return;
    }
    password.value = '';
    password.focus();
  });

  function makeConfetti() {
    const colors = ['#65dd68', '#f1cf52', '#60aef1', '#ee7797', '#58d5df', '#a38af1'];
    confetti.replaceChildren();
    for (let i = 0; i < 90; i++) {
      const piece = document.createElement('i');
      piece.style.left = Math.random() * 100 + '%';
      piece.style.background = colors[i % colors.length];
      piece.style.animationDelay = (Math.random() * 1.2) + 's';
      piece.style.animationDuration = (2.4 + Math.random() * 1.8) + 's';
      piece.style.setProperty('--drift', ((Math.random() - .5) * 220) + 'px');
      confetti.appendChild(piece);
    }
  }

  function showSuccess() {
    makeConfetti();
    success.classList.add('show');
    success.setAttribute('aria-hidden', 'false');
    setTimeout(() => { window.location.href = redirectUrl; }, 3200);
  }

  dashboard.addEventListener('click', () => { window.location.href = redirectUrl; });

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    submit.classList.add('loading');
    submit.disabled = true;
    const body = new URLSearchParams(new FormData(form));
    try {
      const response = await fetch('/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: body.toString(),
        redirect: 'manual'
      });
      if (response.status === 401 || response.status === 403 || response.status === 429) {
        window.location.reload();
        return;
      }
      const next = form.elements.next.value;
      redirectUrl = typeof next === 'string' && next.startsWith('/') && !next.startsWith('//') ? next : '/';
      showSuccess();
    } catch (_error) {
      submit.classList.remove('loading');
      submit.disabled = false;
      window.location.reload();
    }
  });
})();
