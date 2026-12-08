import { config } from '../config.ts';

/**
 * Connexion unique via le portail (Supabase Auth du portail).
 * Le portail transmet le jeton d'accès Supabase de l'utilisateur ; on le fait vérifier
 * par Supabase lui-même, puis on lit, avec ce même jeton, les rôles de l'utilisateur
 * (les règles RLS du portail ne lui laissent voir que les siens).
 */
export type PortalRole = 'super_admin' | 'admin_app' | 'gestionnaire' | 'membre' | 'client' | 'prospect' | 'affilie';

export interface PortalIdentity {
  email: string;
  name: string;
  /** Rôle de l'utilisateur pour cette application (ou super_admin), sinon null. */
  role: PortalRole | null;
}

export const portalEnabled = (): boolean => Boolean(config.portal.supabaseUrl && config.portal.supabaseKey);

async function call<T>(path: string, token: string): Promise<T> {
  const res = await fetch(`${config.portal.supabaseUrl}${path}`, {
    headers: { apikey: config.portal.supabaseKey, Authorization: `Bearer ${token}`, Accept: 'application/json' },
    signal: AbortSignal.timeout(8000),
  });
  if (res.status === 401 || res.status === 403) throw new PortalTokenError();
  if (!res.ok) throw new Error(`Portail : réponse ${res.status} sur ${path.split('?')[0]}`);
  return (await res.json()) as T;
}

export class PortalTokenError extends Error {
  constructor() {
    super('Jeton du portail invalide ou expiré.');
  }
}

const RANK: Record<string, number> = { super_admin: 5, admin_app: 4, gestionnaire: 3, membre: 2, client: 1, prospect: 1, affilie: 1 };

export async function verifyPortalToken(token: string): Promise<PortalIdentity> {
  if (!/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token) || token.length > 4096) throw new PortalTokenError();
  const user = await call<{ id: string; email?: string; email_confirmed_at?: string | null; user_metadata?: { nom?: string } }>('/auth/v1/user', token);
  if (!user?.id || !user.email) throw new PortalTokenError();
  if (!user.email_confirmed_at) throw new PortalTokenError();

  const uid = encodeURIComponent(user.id);
  const [roles, profils] = await Promise.all([
    call<{ app: string; role: string }[]>(`/rest/v1/roles_apps?select=app,role&user_id=eq.${uid}`, token),
    call<{ nom: string | null }[]>(`/rest/v1/profils?select=nom&id=eq.${uid}`, token),
  ]);

  const mine = roles
    .filter((r) => r.app === config.portal.appCode || (r.app === '*' && r.role === 'super_admin'))
    .sort((a, b) => (RANK[b.role] ?? 0) - (RANK[a.role] ?? 0));

  return {
    email: user.email.toLowerCase(),
    name: (profils[0]?.nom || user.user_metadata?.nom || user.email.split('@')[0]).slice(0, 120),
    role: (mine[0]?.role as PortalRole) ?? null,
  };
}
