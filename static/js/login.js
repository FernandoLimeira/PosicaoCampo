const form = document.querySelector('#login-form');
const errorBox = document.querySelector('#auth-error');
const submitButton = document.querySelector('#submit-button');
const passwordInput = document.querySelector('#password');
const passwordToggle = document.querySelector('#toggle-password');
const rememberInput = document.querySelector('#remember-me');
const confirmationInput = document.querySelector('#password-confirmation');
const signOutButton = document.querySelector('#auth-sign-out');

function setPasswordVisible(visible) {
  passwordInput.type = visible ? 'text' : 'password';
  const label = visible ? 'Ocultar senha' : 'Mostrar senha';
  passwordToggle.setAttribute('aria-label', label);
  passwordToggle.setAttribute('title', label);
  passwordToggle.setAttribute('aria-pressed', String(visible));
  document.querySelector('#eye-show').hidden = visible;
  document.querySelector('#eye-hide').hidden = !visible;
}

passwordToggle?.addEventListener('click', () => {
  setPasswordVisible(passwordInput.type === 'password');
});

function showError(message) {
  errorBox.textContent = message;
  errorBox.hidden = !message;
}

function setAuthBusy(busy) {
  submitButton.disabled = busy;
  if (signOutButton) signOutButton.disabled = busy;
}

async function authRequest(action, body, fallbackError) {
  const response = await fetch(`/api/auth/${action}`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  if (!response.headers.get('content-type')?.includes('application/json')) {
    throw new Error('O servidor não respondeu corretamente. Verifique a conexão e tente novamente.');
  }
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || fallbackError);
  return data;
}

form.addEventListener('submit', async event => {
  event.preventDefault();
  if (submitButton.disabled) return;
  showError('');
  setAuthBusy(true);
  if (passwordToggle) setPasswordVisible(false);

  try {
    const password = passwordInput.value;
    const data = confirmationInput
      ? await authRequest('change-initial-password', { password, confirmation: confirmationInput.value }, 'Não foi possível salvar a senha.')
      : await authRequest('login', { name: document.querySelector('#name').value.trim(), password, remember_me: rememberInput.checked }, 'Não foi possível entrar.');
    const baseUnit = ['PPT', 'NRD', 'RBR', 'PST'].includes(data.user?.base_unit) ? data.user.base_unit : 'PPT';
    const landing = data.landing_page || '/';
    window.location.href = `${landing}${landing === '/' ? `?unit=${baseUnit}` : ''}`;
  } catch (error) {
    showError(error.message || 'Não foi possível entrar.');
  } finally {
    setAuthBusy(false);
  }
});

signOutButton?.addEventListener('click', async () => {
  setAuthBusy(true);
  showError('');
  try {
    await authRequest('logout', {}, 'Não foi possível sair.');
    window.location.href = '/login';
  } catch (error) {
    showError(error.message);
  } finally {
    setAuthBusy(false);
  }
});
