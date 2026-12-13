import { i18nBuilder } from 'keycloakify/login';
export const { useI18n } = i18nBuilder.withThemeName<'project-management'>()
  .withExtraLanguages({ vi: { label: 'Tiếng Việt', getMessages: () => import('./vi') } })
  .withCustomTranslations({
    vi: { productName: 'Quản lý dự án & quy trình', productTagline: 'Cùng kết nối công việc và tiến tới mục tiêu.', signingIn: 'Đang đăng nhập…' },
    en: { productName: 'Project & Workflow Management', productTagline: 'Bring your work together and move towards your goals.', signingIn: 'Signing in…' },
  }).build();
