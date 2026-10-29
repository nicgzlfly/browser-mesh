// 默认站点规则(spec §12.3): 只放与地区无关的通用类别, 首次建库写入, 全部 read_only
// 地区性的(各国银行 / 支付 / 券商)和会挡住代登录的(账号登录页)做成 presets/*.json, 在配置 sitePresets 里按需启用
export const SITE_DEFAULTS = [
  // —— 密码管理器 ——
  { pattern: '*.1password.com', policy: 'read_only', note: '1Password(含 my.1password.com vault)' },
  { pattern: '*.bitwarden.com', policy: 'read_only', note: 'Bitwarden(含 vault.bitwarden.com)' },
  { pattern: '*.lastpass.com', policy: 'read_only', note: 'LastPass' },
  { pattern: '*.dashlane.com', policy: 'read_only', note: 'Dashlane' },
  { pattern: '*.keepersecurity.com', policy: 'read_only', note: 'Keeper' },
  // —— 主流支付 ——
  { pattern: '*.paypal.com', policy: 'read_only', note: 'PayPal' },
  { pattern: 'dashboard.stripe.com', policy: 'read_only', note: 'Stripe 控制台(只挡 dashboard, 不挡 api.stripe.com)' },
  // —— 邮箱 / 账号的安全设置页(只拦安全设置路径, 不挡登录) ——
  { pattern: 'myaccount.google.com/security', policy: 'read_only', note: 'Google 账号安全设置' },
  { pattern: 'account.microsoft.com/security', policy: 'read_only', note: 'Microsoft 账号安全设置' },
  { pattern: 'account.apple.com', policy: 'read_only', note: 'Apple 账号管理' },
  { pattern: 'account.proton.me', policy: 'read_only', note: 'Proton 账号' },
  { pattern: 'login.yahoo.com/account/security', policy: 'read_only', note: 'Yahoo 账号安全设置' },
];
