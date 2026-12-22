// Tiny i18n. The user's preferred language lives in a module
// singleton (mirrored from the settings API by setUiLanguage). Every
// `t('key')` lookup reads through this singleton, and the
// `useUiLanguage()` hook lets components re-render when the language
// flips so the new bundle takes effect immediately without a
// full app reload.
//
// Only the most visible labels are translated — bulk user-generated
// content (captions, comments, DMs) goes through the LLM-backed
// translation service on the backend.

import React, { useSyncExternalStore } from 'react';

export type UiLang = 'en' | 'es';

const STRINGS = {
  // ── Tabs / nav ─────────────────────────────────────────────────────
  'tab.feed': { en: 'Main Street', es: 'Avenida Principal' },
  'tab.explore': { en: 'Explore', es: 'Explorar' },
  'tab.create': { en: 'Create', es: 'Crear' },
  'tab.channels': { en: 'Channels', es: 'Canales' },
  'tab.profile': { en: 'Profile', es: 'Perfil' },
  'tab.notifications': { en: 'Notifications', es: 'Notificaciones' },
  'tab.messages': { en: 'Messages', es: 'Mensajes' },

  // ── Generic actions ────────────────────────────────────────────────
  'action.post': { en: 'Post', es: 'Publicar' },
  'action.cancel': { en: 'Cancel', es: 'Cancelar' },
  'action.save': { en: 'Save', es: 'Guardar' },
  'action.send': { en: 'Send', es: 'Enviar' },
  'action.follow': { en: 'Follow', es: 'Seguir' },
  'action.following': { en: 'Following', es: 'Siguiendo' },
  'action.unfollow': { en: 'Unfollow', es: 'Dejar de seguir' },
  'action.message': { en: 'Message', es: 'Mensaje' },
  'action.delete': { en: 'Delete', es: 'Eliminar' },
  'action.share': { en: 'Share', es: 'Compartir' },
  'action.download': { en: 'DOWNLOAD', es: 'DESCARGAR' },
  'action.view': { en: 'VIEW', es: 'VER' },
  'action.add': { en: 'ADD', es: 'AÑADIR' },
  'action.swap': { en: 'SWAP', es: 'CAMBIAR' },
  'action.search': { en: 'Search people…', es: 'Buscar personas…' },
  'action.readMore': { en: 'Read more ▾', es: 'Leer más ▾' },
  'action.seeOriginal': { en: 'See original', es: 'Ver original' },
  'action.seeTranslation': { en: 'See translation', es: 'Ver traducción' },

  // ── Streets ────────────────────────────────────────────────────────
  'street.main': { en: 'Main Street', es: 'Avenida Principal' },
  'street.private': { en: 'Private Street', es: 'Avenida Privada' },
  'street.empty.main': { en: 'Main Street is empty', es: 'La Avenida Principal está vacía' },
  'street.empty.private': { en: 'Private Street is empty', es: 'La Avenida Privada está vacía' },

  // ── Profile ────────────────────────────────────────────────────────
  'profile.followers': { en: 'Followers', es: 'Seguidores' },
  'profile.followingCount': { en: 'Following', es: 'Siguiendo' },
  'profile.tabs.street': { en: 'Street', es: 'Calle' },
  'profile.tabs.channels': { en: 'Channels', es: 'Canales' },

  // ── Channels / Guide ───────────────────────────────────────────────
  'channels.guide.title': { en: 'Channel Guide', es: 'Guía de Canales' },
  'channels.lineup': { en: 'LINEUP', es: 'PROGRAMA' },
  'channels.myBroadcast': { en: 'MY BROADCAST', es: 'MI EMISIÓN' },
  'channels.yourChannel': { en: 'Your Channel', es: 'Tu Canal' },
  'channels.empty': { en: 'Empty channel', es: 'Canal vacío' },
  'channels.handLeft': { en: '◁ Left hand', es: '◁ Mano izquierda' },
  'channels.handRight': { en: 'Right hand ▷', es: 'Mano derecha ▷' },

  // ── Create ─────────────────────────────────────────────────────────
  'create.captionPlaceholder': { en: 'What\'s on your mind?', es: '¿En qué estás pensando?' },
  'create.rights.title': { en: 'Content Rights', es: 'Derechos del contenido' },
  'create.rights.protect': { en: 'Publish & Protect', es: 'Publicar y proteger' },
  'create.rights.fairUse': { en: 'Post as Fair Use', es: 'Publicar como uso justo' },
  'create.rights.protectDesc': { en: 'Fingerprinted and legally registered as yours. Certificate issued under penalty of perjury.', es: 'Registrado con huella digital y legalmente como tuyo. Certificado emitido bajo pena de perjurio.' },
  'create.rights.fairDesc': { en: 'No ownership claimed. Anyone can share or use this content freely.', es: 'Sin reclamo de propiedad. Cualquiera puede compartir o usar este contenido libremente.' },

  // ── Settings ───────────────────────────────────────────────────────
  'settings.title': { en: 'Settings', es: 'Configuración' },
  'settings.section.language': { en: 'Language', es: 'Idioma' },
  'settings.section.notifications': { en: 'Notifications', es: 'Notificaciones' },
  'settings.section.privacy': { en: 'Privacy', es: 'Privacidad' },
  'settings.section.account': { en: 'Account', es: 'Cuenta' },
  'settings.language.title': { en: 'Translate posts & messages', es: 'Traducir publicaciones y mensajes' },
  'settings.language.desc': { en: 'Show content in your language. Tap "See original" on any translated post to see what was actually written.', es: 'Muestra el contenido en tu idioma. Toca "Ver original" en cualquier publicación traducida para ver lo que se escribió realmente.' },

  // ── Conversation ───────────────────────────────────────────────────
  'conv.loading': { en: 'Loading...', es: 'Cargando…' },
  'conv.startConversation': { en: 'Start the conversation', es: 'Inicia la conversación' },
  'conv.empty': { en: 'Messages are private between you and', es: 'Los mensajes son privados entre tú y' },
  'conv.placeholder': { en: 'Message…', es: 'Mensaje…' },
} as const;

// ─── English → Spanish phrase table for auto-translation ───────────────────
// Looked up by the global Text monkey-patch so any hard-coded English
// child in the app gets swapped in Spanish mode without touching the
// call sites. Keep entries here in normalized form (Title Case where
// the UI uses it, original punctuation). Composite strings with
// interpolation won't match — those need explicit t() / phrase calls.
const EN_TO_ES: Record<string, string> = {
  // Common buttons & actions
  'Post': 'Publicar', 'Posts': 'Publicaciones', 'Cancel': 'Cancelar', 'Save': 'Guardar',
  'Send': 'Enviar', 'Submit': 'Enviar', 'Edit': 'Editar', 'Delete': 'Eliminar',
  'Share': 'Compartir', 'Follow': 'Seguir', 'Following': 'Siguiendo',
  'Unfollow': 'Dejar de seguir', 'Message': 'Mensaje', 'Messages': 'Mensajes',
  'Bulletin': 'Boletín', 'Download': 'Descargar', 'DOWNLOAD': 'DESCARGAR',
  'View': 'Ver', 'VIEW': 'VER', 'Add': 'Añadir', 'ADD': 'AÑADIR',
  'ADD SOME': 'AÑADIR', 'Swap': 'Cambiar', 'SWAP': 'CAMBIAR',
  'Open': 'Abrir', 'Close': 'Cerrar', 'Back': 'Atrás', '← Back': '← Atrás',
  'Skip': 'Omitir', 'Next': 'Siguiente', 'Continue': 'Continuar', 'Done': 'Listo',
  'Sign In': 'Iniciar sesión', 'Sign Up': 'Registrarse', 'Sign in': 'Iniciar sesión',
  'Sign out': 'Cerrar sesión', 'Sign Out': 'Cerrar sesión',
  'Log out': 'Cerrar sesión', 'Log In': 'Iniciar sesión',
  'Create Account': 'Crear cuenta', 'Create your account': 'Crea tu cuenta',
  'Already have an account?': '¿Ya tienes una cuenta?',
  'Browse': 'Explorar', 'Search': 'Buscar', 'Refresh': 'Actualizar',
  'Loading...': 'Cargando…', 'Loading': 'Cargando',
  'CANCEL': 'CANCELAR', 'CONTINUE': 'CONTINUAR', 'POST': 'PUBLICAR',
  'Try again': 'Inténtalo de nuevo', 'OK': 'OK', 'Go back': 'Volver',

  // Section headers
  'Settings': 'Configuración', 'Notifications': 'Notificaciones',
  'Privacy': 'Privacidad', 'Account': 'Cuenta', 'Language': 'Idioma',
  'Profile': 'Perfil', 'Channels': 'Canales', 'Channel': 'Canal',
  'Street': 'Calle', 'Streets': 'Calles', 'Explore': 'Explorar',
  'Feed': 'Inicio', 'Home': 'Inicio',
  'Main Street': 'Avenida Principal', 'Private Street': 'Avenida Privada',
  'Public Feed': 'Feed público',

  // Profile labels
  'Followers': 'Seguidores',
  'Bio': 'Biografía', 'Display name': 'Nombre para mostrar', 'Display Name': 'Nombre',
  'Username': 'Nombre de usuario', 'Email': 'Correo electrónico',
  'Password': 'Contraseña', 'Current Password': 'Contraseña actual',
  'New Password': 'Nueva contraseña', 'Confirm Password': 'Confirmar contraseña',
  'Change Password': 'Cambiar contraseña',
  'Recovery Key': 'Clave de recuperación',
  'Your Channel': 'Tu Canal', 'Empty channel': 'Canal vacío',
  'No broadcast right now': 'Sin emisión en este momento',
  'Set your broadcast': 'Configura tu emisión',
  'Channel Guide': 'Guía de canales',
  'LINEUP': 'PROGRAMA', 'MY BROADCAST': 'MI EMISIÓN',
  '◁ Left hand': '◁ Mano izquierda', 'Right hand ▷': 'Mano derecha ▷',
  'No channels available yet.': 'Aún no hay canales disponibles.',
  'Follow creators who post to Channels to tune in.':
    'Sigue a creadores que publiquen en Canales para sintonizar.',

  // Feed & posts
  'Main Street is empty': 'La Avenida Principal está vacía',
  'Private Street is empty': 'La Avenida Privada está vacía',
  'Read more ▾': 'Leer más ▾', 'Read more': 'Leer más',
  'See original': 'Ver original', 'See translation': 'Ver traducción',
  'No title': 'Sin título', 'Untitled': 'Sin título',
  'Pinned': 'Fijado', 'Rebroadcast': 'Reemisión',
  'Public': 'Público',
  'Obi': 'Obi', 'Obi Only': 'Solo Obi', 'Obi.lat Only': 'Solo Obi.lat',
  'Followers Only': 'Solo seguidores',
  'Public Post': 'Publicación pública',
  'Obi Post': 'Publicación Obi',
  'Followers Only Post': 'Publicación solo para seguidores',
  'Protected': 'Protegido', 'Fair Use': 'Uso justo',
  'Rebroadcast by': 'Reemitido por', 'You': 'Tú',

  // Comments
  'Reply': 'Responder', 'Comment': 'Comentar', 'Comments': 'Comentarios',
  'Write a comment…': 'Escribe un comentario…',
  'No comments yet': 'Aún no hay comentarios',

  // Create
  'What\'s on your mind?': '¿En qué estás pensando?',
  'Caption': 'Pie de foto', 'Title': 'Título',
  'Content Rights': 'Derechos del contenido',
  'Publish & Protect': 'Publicar y proteger',
  'Post as Fair Use': 'Publicar como uso justo',
  'Visibility': 'Visibilidad',
  'Add to channels': 'Añadir a canales',
  'Add to Channels': 'Añadir a canales',
  'Upload a file': 'Subir un archivo',
  'Pick files': 'Elegir archivos',
  'Limit reached: 10 attachments per post':
    'Límite alcanzado: 10 archivos por publicación',
  'Files exceed 1 GB total per post':
    'Los archivos superan 1 GB total por publicación',
  'Heads up': 'Aviso', 'HEADS UP': 'AVISO',
  'Obi cannot protect you from malicious files':
    'Obi no puede protegerte de archivos maliciosos',
  'DOWNLOAD ANYWAY': 'DESCARGAR DE TODOS MODOS',

  // Settings
  'Translate posts & messages': 'Traducir publicaciones y mensajes',
  'Show content in your language. Tap "See original" on any translated post to see what was actually written.':
    'Muestra el contenido en tu idioma. Toca "Ver original" en cualquier publicación traducida para ver lo que se escribió realmente.',
  'English': 'Inglés', 'Spanish': 'Español', 'Español': 'Español',
  'Profile is public': 'El perfil es público',
  'Default post protection': 'Protección de publicación por defecto',
  'Default visibility': 'Visibilidad por defecto',
  'Content filter': 'Filtro de contenido',
  'Click sounds': 'Sonidos al tocar',
  'PIN lock': 'Bloqueo con PIN',
  'Logged in as': 'Sesión iniciada como',
  'Notify on copyright issues': 'Notificar sobre problemas de derechos',
  'Notify on new followers': 'Notificar sobre nuevos seguidores',
  'Notify on new messages': 'Notificar sobre nuevos mensajes',
  'Logout': 'Cerrar sesión', 'Delete Account': 'Eliminar cuenta',

  // Welcome / auth
  'Your content. Your rights. Your platform.':
    'Tu contenido. Tus derechos. Tu plataforma.',
  'Before you continue': 'Antes de continuar',
  'Obi is intended for adults only.': 'Obi está destinado solo a adultos.',
  'Please confirm your age to proceed.':
    'Por favor confirma tu edad para continuar.',
  'I am under 18': 'Soy menor de 18',
  'AGE CHECK': 'VERIFICACIÓN DE EDAD',
  'You must be 18 or older to use Obi.':
    'Debes tener 18 años o más para usar Obi.',
  "I'M UNDER 18": 'SOY MENOR DE 18',
  "I'M 18 OR OLDER": 'TENGO 18 O MÁS',
  'I confirm that I am': 'Confirmo que tengo',
  '18 years of age or older': '18 años o más',
  "and I agree to Obi's Terms of Service.":
    'y acepto los Términos de Servicio de Obi.',
  'By continuing you agree to our Terms of Service and Privacy Policy':
    'Al continuar aceptas nuestros Términos de Servicio y Política de Privacidad',
  'Obi is intended for adults 18 and older.':
    'Obi está destinado a adultos de 18 años o más.',

  // Notifications
  'You have no notifications yet.': 'Aún no tienes notificaciones.',
  'Mark all as read': 'Marcar todas como leídas',
  'liked your post': 'le gustó tu publicación',
  'commented on your post': 'comentó en tu publicación',
  'started following you': 'comenzó a seguirte',
  'rebroadcast your post': 'reemitió tu publicación',
  'sent you a message': 'te envió un mensaje',

  // Empty states
  'No results': 'Sin resultados',
  'No posts yet': 'Aún no hay publicaciones',
  'No followers yet': 'Aún no hay seguidores',
  'Not following anyone yet': 'Aún no sigue a nadie',
  'User not found': 'Usuario no encontrado',
  'Broadcast not found': 'Emisión no encontrada',
  'No channels available yet': 'Aún no hay canales disponibles',

  // Conversation
  'Start the conversation': 'Inicia la conversación',
  'Search people...': 'Buscar personas...',
  'Search people…': 'Buscar personas…',
  'Already at slot': 'Ya está en esa posición',

  // Misc
  'Yes': 'Sí', 'No': 'No', 'Public Street': 'Avenida Pública',
  'Your data stays yours': 'Tus datos siguen siendo tuyos',

  // Profile (own + other)
  'No bio yet': 'Aún sin biografía', 'No bio yet.': 'Aún sin biografía.',
  'Edit profile': 'Editar perfil', 'Edit Profile': 'Editar perfil',
  'Save profile': 'Guardar perfil', 'Save changes': 'Guardar cambios',
  'Change photo': 'Cambiar foto', 'Remove photo': 'Quitar foto',
  'Avatar': 'Avatar', 'Banner': 'Banner',
  'View profile': 'Ver perfil', 'Bulletin board': 'Tablón',
  'No posts': 'Sin publicaciones', 'No broadcasts': 'Sin emisiones',
  'No broadcasts yet': 'Aún no hay emisiones',

  // Notifications page (extras)
  'No notifications yet': 'Aún no hay notificaciones',
  'just now': 'ahora mismo', 'Just now': 'Ahora mismo',
  'New notification': 'Nueva notificación',

  // Messages list
  'No messages yet': 'Aún no hay mensajes',
  'Start a conversation': 'Inicia una conversación',
  'Send a message': 'Enviar un mensaje',
  'New conversation': 'Nueva conversación',
  'Search users…': 'Buscar usuarios…', 'Search users...': 'Buscar usuarios...',
  'Type a message…': 'Escribe un mensaje…', 'Type a message...': 'Escribe un mensaje...',
  'No conversations yet': 'Aún no hay conversaciones',
  'No conversations yet.': 'Aún no hay conversaciones.',
  'Find people to message': 'Encuentra personas para enviar mensajes',

  // Data card / settings dropdown items
  'Data Card': 'Tarjeta de datos', 'Digital Data Card': 'Tarjeta de datos digital',
  'My data': 'Mis datos', 'Linked accounts': 'Cuentas vinculadas',
  'Linked Accounts': 'Cuentas vinculadas',
  'Recovery key': 'Clave de recuperación',
  'Help': 'Ayuda', 'Support': 'Soporte', 'About': 'Acerca de',
  'Terms of Service': 'Términos de servicio',
  'Privacy Policy': 'Política de privacidad',
  'Community Guidelines': 'Normas de la comunidad',

  // Channels feed
  'PLAY': 'REPRODUCIR', 'Play': 'Reproducir', 'Pause': 'Pausar',
  'Shuffle': 'Aleatorio', 'Loop': 'Repetir',
  'Tune in': 'Sintonizar', 'TUNE IN': 'SINTONIZAR',
  'Up next': 'A continuación', 'Now playing': 'Reproduciendo',

  // Visibility labels (post detail / picker)
  'Visible to everyone, including non-Obi users':
    'Visible para todos, incluyendo usuarios no Obi',
  'Visible to all logged-in Obi users only':
    'Visible solo para usuarios Obi conectados',
  'Only your followers can see this on their Private Street':
    'Solo tus seguidores pueden verlo en su Avenida Privada',

  // Post detail bottom sheet
  'Save to bulletin': 'Guardar en tablón',
  'Pin to bulletin': 'Fijar en tablón',
  'Unpin from bulletin': 'Quitar del tablón',
  'Report post': 'Reportar publicación',
  'Hide post': 'Ocultar publicación',
  'Block user': 'Bloquear usuario',
  'Copy link': 'Copiar enlace',
  'Posted to': 'Publicado en',

  // Status / common single words
  'now': 'ahora', 'today': 'hoy', 'yesterday': 'ayer',
  'minutes ago': 'minutos atrás', 'hours ago': 'horas atrás', 'days ago': 'días atrás',
  'minute ago': 'minuto atrás', 'hour ago': 'hora atrás', 'day ago': 'día atrás',
  's': 's', 'm': 'm', 'h': 'h', 'd': 'd',

  // Modal / alert text
  'Confirm': 'Confirmar', 'Are you sure?': '¿Estás seguro?',
  'This cannot be undone.': 'Esto no se puede deshacer.',
  'Discard': 'Descartar', 'Discard changes?': '¿Descartar cambios?',
  'Discard changes': 'Descartar cambios',

  // Settings rows / labels seen on screen
  'PROFILE': 'PERFIL', 'CONTENT': 'CONTENIDO', 'APPEARANCE': 'APARIENCIA',
  'NOTIFICATIONS': 'NOTIFICACIONES', 'SECURITY': 'SEGURIDAD',
  'ACCOUNT': 'CUENTA', 'PRIVACY': 'PRIVACIDAD', 'LANGUAGE': 'IDIOMA',
  'Default visibility for new posts':
    'Visibilidad por defecto para nuevas publicaciones',
  'Default protection for new posts':
    'Protección por defecto para nuevas publicaciones',
  'Filter sensitive content': 'Filtrar contenido sensible',
  'Make profile discoverable': 'Hacer perfil descubrible',
  'Theme': 'Tema', 'Square': 'Cuadrado', 'Bubble': 'Burbuja',
  'Squared · Mono': 'Cuadrado · Mono', 'Bubbled · Soft': 'Burbujeado · Suave',
  'sharp corners, monospace type': 'esquinas afiladas, tipo monoespaciado',
  'rounded corners, system type': 'esquinas redondeadas, tipo del sistema',
  'Accent color': 'Color de acento', 'Pick an accent color': 'Elige un color de acento',

  // Auth screens
  'Welcome': 'Bienvenido', 'Welcome back': 'Bienvenido de nuevo',
  'Enter your username': 'Ingresa tu nombre de usuario',
  'Enter your password': 'Ingresa tu contraseña',
  'Forgot password?': '¿Olvidaste tu contraseña?',
  "Don't have an account?": '¿No tienes una cuenta?',
  'Recover account': 'Recuperar cuenta',
  'Use my own email': 'Usar mi correo',
  'Use Obi email': 'Usar correo Obi',

  // Channel guide row tags
  'Set Channel': 'Configurar canal', 'Tune': 'Sintonizar',

  // Common errors
  'Something went wrong': 'Algo salió mal',
  'Try again later': 'Inténtalo más tarde',
  'Connection error': 'Error de conexión',
  'Connection error. Is the server running?':
    'Error de conexión. ¿Está el servidor en ejecución?',
  'Network error': 'Error de red',
  'Failed': 'Falló', 'Success': 'Listo',

  // Lower-case templated word slots (e.g. "5 followers", "12 posts").
  'followers': 'seguidores', 'posts': 'publicaciones', 'following': 'siguiendo',
  'comments': 'comentarios', 'likes': 'me gusta', 'channels': 'canales',
  'reposts': 'reemisiones', 'shares': 'compartidos',
  'Suggested People': 'Personas sugeridas', 'Suggested people': 'Personas sugeridas',
  'People you may know': 'Personas que podrías conocer',

  // Reauth / digital data card gate
  'Verify Identity': 'Verificar identidad',
  'Verify & Continue': 'Verificar y continuar',
  'Enter your password to access your': 'Ingresa tu contraseña para acceder a tu',
  'Please enter your password': 'Por favor ingresa tu contraseña',
  'Incorrect password': 'Contraseña incorrecta',
  'HIDE': 'OCULTAR', 'SHOW': 'MOSTRAR',

  // Data card / certificate screen
  'Identity Certificate': 'Certificado de identidad',
  'Content Registry': 'Registro de contenido',
  'Ownership Declaration': 'Declaración de propiedad',
  'Certificate Holder': 'Titular del certificado',
  'Certificate ID': 'ID del certificado',
  'Server Signature': 'Firma del servidor',
  'Server signature': 'Firma del servidor',
  'Fingerprint': 'Huella digital',
  'Cert Issued': 'Certificado emitido',
  'Certificate Issued': 'Certificado emitido',
  'Certified': 'Certificado', 'Active': 'Activo', 'Inactive': 'Inactivo',
  'Published': 'Publicado', 'Posted': 'Publicado',
  'Legal': 'Legal', 'Content': 'Contenido',
  'Removed': 'Eliminado', 'Video post': 'Publicación de video',
  'No protected content yet': 'Aún sin contenido protegido',
  'No fair use posts yet': 'Aún sin publicaciones de uso justo',
  'No reason provided': 'No se proporcionó motivo',
  'PDF': 'PDF', 'Download PDF': 'Descargar PDF', 'Download as PDF': 'Descargar como PDF',
  'Retract': 'Retractar', 'Retract this work': 'Retractar esta obra',
  'Reason': 'Motivo', 'Confirm retraction': 'Confirmar retractación',
  'Why are you retracting?': '¿Por qué te retractas?',

  // Settings page extras
  'Obi Email': 'Correo Obi',
  'Personal Email': 'Correo personal',
  'Member Since': 'Miembro desde',
  'Click Sound': 'Sonido al tocar',
  'Click sound': 'Sonido al tocar',
  'Messages PIN Lock': 'Bloqueo PIN de mensajes',
  'Change PIN': 'Cambiar PIN',
  'Update your Messages PIN': 'Actualiza tu PIN de mensajes',
  'Accent Color': 'Color de acento',
  'Enter your recovery key': 'Ingresa tu clave de recuperación',
  'New password': 'Nueva contraseña',
  'Confirm new password': 'Confirma la nueva contraseña',
  'Update password': 'Actualizar contraseña',
  'Password updated': 'Contraseña actualizada',
  'Password updated successfully': 'Contraseña actualizada con éxito',
  'Delete account': 'Eliminar cuenta',
  'This action cannot be undone.': 'Esta acción no se puede deshacer.',
  'Current password': 'Contraseña actual',
  'Privacy & Filters': 'Privacidad y filtros',

  // Welcome page rotating taglines
  'Your content. Your rights.': 'Tu contenido. Tus derechos.',
  'Own what you create.': 'Sé dueño de lo que creas.',
  'Built for creators, not corporations.': 'Hecho para creadores, no para corporaciones.',
  'Copyright protection, automated.': 'Protección de derechos de autor, automatizada.',
  'Your work is yours. Period.': 'Tu trabajo es tuyo. Punto.',
  'Liberate the internet.': 'Libera el internet.',
  'Honesty. Integrity. Freedom.': 'Honestidad. Integridad. Libertad.',

  // ─── Auto-generated bulk translations from src/ scan ───
  'Add Account': 'Añadir cuenta',
  'Add a caption or media to post': 'Añadir un pie de foto o contenido multimedia a la publicación',
  'Add a title for each track': 'Añadir un título para cada pista',
  'Add a video to post to Channels': 'Añadir un video para publicar en Canales',
  'Add an album or EP title': 'Añadir un título de álbum o EP',
  'Add artwork for your music': 'Añadir arte para tu música',
  'Album / EP title': 'Título del álbum / EP',
  'Already have an account? Sign in': '¿Ya tienes una cuenta? Iniciar sesión',
  'Appearance': 'Apariencia',
  'Artwork': 'Arte',
  'BROADCAST ORDER': 'ORDEN DE TRANSMISIÓN',
  'Broadcasts only': 'Solo transmisiones',
  'Broadcasts you post or rebroadcast to Channels will appear here.': 'Aquí aparecerán las transmisiones que publiques o retransmitas en Canales.',
  'Channel Lineup': 'Programación de Canales',
  'Channel idle': 'Canal inactivo',
  'Channels Broadcast': 'Canales en Transmisión',
  'Choose a 3-digit PIN for Messages': 'Elija un PIN de 3 dígitos para Mensajes',
  'Choose a new 3-digit PIN': 'Elija un nuevo PIN de 3 dígitos',
  'Confirm PIN': 'Confirmar PIN',
  'Confirm ownership for all protected tracks': 'Confirmar propiedad de todas las pistas protegidas',
  'Container is empty.': 'El contenedor está vacío.',
  'Create one': 'Crear uno',
  'Current password is required': 'Se requiere la contraseña actual',
  'Custom key must be at least 8 characters': 'La clave personalizada debe tener al menos 8 caracteres',
  'DELETE': 'ELIMINAR',
  'Danger Zone': 'Zona de Peligro',
  'Email is required': 'Se requiere correo electrónico',
  'Enter Current PIN': 'Introduzca el PIN actual',
  'Enter PIN to Disable': 'Introduzca el PIN para deshabilitar',
  'Enter your 3-digit PIN to access Messages': 'Introduzca su PIN de 3 dígitos para acceder a Mensajes',
  'Enter your PIN to disable PIN lock': 'Introduzca su PIN para deshabilitar el bloqueo de PIN',
  'Enter your account Recovery Key to reset your PIN.': 'Introduzca la clave de recuperación de su cuenta para restablecer su PIN.',
  'Enter your current PIN to continue': 'Introduzca su PIN actual para continuar',
  'Enter your new PIN again to confirm': 'Introduzca su nuevo PIN de nuevo para confirmar',
  'Entering Obi...': 'Accediendo a Obi...',
  'Everything you post to the Street will appear here.': 'Todo lo que publiques en la Calle aparecerá aquí.',
  'Explore Channels': 'Explorar Canales',
  'FOLLOW': 'SEGUIR',
  'FOLLOWING': 'SIGUIENDO',
  'Follow creators to see their posts here.': 'Sigue a los creadores para ver sus publicaciones aquí.',
  'Follow creators who post followers-only content to see it here.': 'Sigue a los creadores que publican contenido solo para seguidores para verlo aquí.',
  'Followers-only content stays within the creator\'s circle. Only their followers appear here.': 'El contenido solo para seguidores se mantiene dentro del círculo del creador. Solo aparecen sus seguidores aquí.',
  'Forgot PIN?': '¿Olvidaste tu PIN?',
  'Generate Recovery Key': 'Generar clave de recuperación',
  'Get @obi.lat Email': 'Obtener correo electrónico @obi.lat',
  'Get a free @obi.lat email address.': 'Obtén una dirección de correo electrónico gratuita @obi.lat.',
  'Go to Channels': 'Ir a Canales',
  'Guide': 'Guía',
  'I UNDERSTAND': 'ENTENDIDO',
  'Incorrect PIN': 'PIN incorrecto',
  'Join': 'Unirse',
  'Loading creators...': 'Cargando creadores...',
  'MP3, WAV, FLAC — converted to MP3': 'MP3, WAV, FLAC — convertido a MP3',
  'Message...': 'Mensaje...',
  'Messages PIN': 'PIN de Mensajes',
  'Min. 8 characters': 'Mín. 8 caracteres',
  'More people will appear as Obi grows.': 'A medida que Obi crezca, aparecerán más personas.',
  'Music': 'Música',
  'My Broadcast': 'Mi Transmisión',
  'Native broadcast coming soon': 'Transmisión nativa próximamente',
  'New PIN': 'Nuevo PIN',
  'New Post': 'Nueva Publicación',
  'New password (min. 8 characters)': 'Nueva contraseña (mín. 8 caracteres)',
  'New password is required': 'Se requiere una nueva contraseña',
  'New password must be at least 8 characters': 'La nueva contraseña debe tener al menos 8 caracteres',
  'New passwords do not match': 'Las nuevas contraseñas no coinciden',
  'No GIFs found': 'No se encontraron GIFs',
  'No comments yet. Be the first.': 'Aún no hay comentarios. Sé el primero.',
  'No eligible recipients': 'Ningún destinatario elegible',
  'No preview': 'Sin vista previa',
  'No public channels yet': 'Aún no hay canales públicos',
  'No public posts yet': 'Aún no hay publicaciones públicas',
  'No suggestions yet': 'Aún no hay sugerencias',
  'No users found': 'No se encontraron usuarios',
  'Not following': 'No sigues',
  'Not following — follow to view broadcasts': 'No sigues — sigue para ver transmisiones',
  'Obi is intended for adults only. Please confirm your age to proceed.': 'Obi está destinado solo para adultos. Por favor, confirma tu edad para continuar.',
  'Original post unavailable': 'Publicación original no disponible',
  'PINs do not match — try again': 'Los PIN no coinciden — inténtalo de nuevo',
  'Password must be at least 8 characters': 'La contraseña debe tener al menos 8 caracteres',
  'Password required': 'Contraseña requerida',
  'Pin to Bulletin': 'Pin al Boletín',
  'Play a sound on actions like likes, sends, and follows': 'Reproducir un sonido en acciones como \'me gusta\', envíos y seguimientos',
  'Please enter your email and password': 'Por favor, ingrese su correo electrónico y contraseña',
  'Post not found': 'Publicación no encontrada',
  'Private': 'Privado',
  'Private Messages': 'Mensajes Privados',
  'Reason for retraction...': 'Razón para la retractación...',
  'Recover PIN': 'Recuperar PIN',
  'Recovery & Security': 'Recuperación y Seguridad',
  'Recovery key is required': 'Se requiere la clave de recuperación',
  'Remove': 'Eliminar',
  'Remove from Bulletin': 'Eliminar del Boletín',
  'Remove this post?': '¿Eliminar esta publicación?',
  'Replace video': 'Reemplazar video',
  'Require a 3-digit PIN to access Messages': 'Se requiere un PIN de 3 dígitos para acceder a Mensajes',
  'SHA-256 Fingerprint': 'Huella digital SHA-256',
  'Save Changes': 'Guardar cambios',
  'Save as Private': 'Guardar como privado',
  'Say something about your music...': 'Di algo sobre tu música...',
  'Search GIFs...': 'Buscar GIFs...',
  'Search people to message...': 'Buscar personas para enviar mensajes...',
  'Sensitive content': 'Contenido sensible',
  'Sent': 'Enviado',
  'Set Custom Key': 'Establecer clave personalizada',
  'Set New PIN': 'Establecer nuevo PIN',
  'Set PIN': 'Establecer PIN',
  'Share Link': 'Compartir enlace',
  'Share within circle': 'Compartir dentro del círculo',
  'Shared post': 'Publicación compartida',
  'Sharing Obi Only content': 'Compartiendo contenido solo de Obi',
  'Sign in to follow this channel': 'Inicia sesión para seguir este canal',
  'Sign in to interact': 'Inicia sesión para interactuar',
  'Sorted by most active broadcasters': 'Ordenado por los transmisores más activos',
  'Sound & Feedback': 'Sonido y Comentarios',
  'Street Post': 'Publicación de Calle',
  'TAP TO VIEW': 'TOCAR PARA VER',
  'Tap to replace': 'Toca para reemplazar',
  'Tell people about yourself...': 'Cuéntale a la gente sobre ti...',
  'The post will be removed from your feed but your ownership certificate and fingerprint are kept permanently on your Digital Data Card.': 'La publicación se eliminará de tu feed, pero tu certificado de propiedad y huella digital se conservarán permanentemente en tu Tarjeta de Datos Digital.',
  'Title (optional, 200 chars max)': 'Título (opcional, 200 caracteres máx)',
  'Track title': 'Título de la pista',
  'Try a different search term.': 'Intenta con un término de búsqueda diferente.',
  'Try editing': 'Intentar editar',
  'Upload an audio file for each track': 'Subir un archivo de audio para cada pista',
  'Upload audio': 'Subir audio',
  'Upload broadcast': 'Subir transmisión',
  'Username is required': 'Se requiere nombre de usuario',
  'Username must be at least 3 characters': 'El nombre de usuario debe tener al menos 3 caracteres',
  'Verify & Reset PIN': 'Verificar y restablecer PIN',
  'What do you want to say?  (Up to ~10 pages — long posts collapse to a Read more on the feed.)': '¿Qué quieres decir? (Hasta ~10 páginas — las publicaciones largas se colapsan en Leer más en el feed.)',
  'YOUR CHANNEL POSTS': 'PUBLICACIONES DE TU canal',
  'You can share this link outside of Obi, but the recipient won\'t be able to view it unless they have an Obi account.': 'Puedes compartir este enlace fuera de Obi, pero el destinatario no podrá verlo a menos que tenga una cuenta de Obi.',
  'You don\'t have an Obi email yet': 'Aún no tienes un correo electrónico de Obi',
  'You must confirm the ownership declaration to protect your content': 'Debes confirmar la declaración de propiedad para proteger tu contenido',
  'You reposted this': 'Volviste a publicar esto',
  'Your current password': 'Tu contraseña actual',
  'Your name': 'Tu nombre',
  'Your password': 'Tu contraseña',
  'Your profile is private': 'Tu perfil es privado',
  'Your profile is public': 'Tu perfil es público',
  'ZIP CONTENTS': 'CONTENIDO ZIP',
  'backgroundElement': 'elementoDeFondo',
  'backgroundSelected': 'fondoSeleccionado',
  'contain': 'contener',
  'cover': 'cubrir',
  'default': 'predeterminado',
  'disable': 'deshabilitar',
  'enter_new': 'nuevo',
  'free_use': 'uso libre',
  'image': 'imagen',
  'left': 'izquierda',
  'metadata': 'metadatos',
  'none': 'ninguno',
  'numeric': 'numérico',
  'rebroadcast': 'retransmitir',
  'right': 'derecha',
  'search': 'buscar',
  'setup': 'configuración',
  'suggested': 'sugerido',
  'text': 'texto',
  'transparent': 'transparente',
  'verify_current': 'verificar_actual',
  'word': 'palabra',
  'words': 'palabras',
  'yourname': 'tu_nombre',
  '✓ Saved': '✓ Guardado',
  '⌖ Pinned': '⌖ Fijado',
  '↻ Rebroadcast': '↻ Reemisión',
  '🔒 Your emails stay private': '🔒 Tus correos electrónicos permanecen privados',

};

// Auto-translate a literal English string. Returns the original if no
// match in the bundle or we're already in English. Called from the
// global Text monkey-patch in theme-context.tsx.
export function autoTranslateEn(text: string): string {
  if (currentLang === 'en') return text;
  return EN_TO_ES[text] || text;
}

type Key = keyof typeof STRINGS;

// Module-level mirror so non-hook callers (autoTranslateEn, the bundle
// PDF route, etc.) can read the active language synchronously without
// being inside a React render.
//
// On web we hydrate from localStorage at module load so the first
// render after a hard reload is already in the correct language — no
// flash of English before the async restore kicks in. On native
// AsyncStorage isn't synchronous, so _layout.tsx's useEffect handles
// restoration (a brief flash is acceptable there).
let currentLang: UiLang = 'en';
try {
  if (typeof globalThis !== 'undefined' && (globalThis as any).window?.localStorage) {
    const stored = (globalThis as any).window.localStorage.getItem('obi_ui_language');
    if (stored === 'en' || stored === 'es') currentLang = stored;
  }
} catch {}

// Setter the LanguageProvider registers. setUiLanguage() routes
// through this to trigger Context-based re-renders across the tree.
let providerSet: ((l: UiLang) => void) | null = null;

const LanguageContext = React.createContext<UiLang>('en');

// Wraps the app and is the source of truth for re-renders. The
// useState here gives us standard React subscription semantics —
// every consumer of the context updates when the state changes.
// useSyncExternalStore + a module-level Set worked in theory but
// failed in practice (per-Text subscriptions weren't firing
// reliably under React Native Web + StrictMode), so we use the
// boring well-understood Context path instead.
export function LanguageProvider({ children }: { children: React.ReactNode }) {
  const [lang, setLang] = React.useState<UiLang>(currentLang);
  React.useEffect(() => {
    providerSet = setLang;
    return () => { providerSet = null; };
  }, []);
  // Keep the module mirror in sync so autoTranslateEn() outside a
  // render still returns the right language.
  React.useEffect(() => { currentLang = lang; }, [lang]);
  // createElement instead of JSX so this file can stay .ts (JSX in
  // .ts gets parsed as TypeScript generics).
  return React.createElement(
    LanguageContext.Provider,
    { value: lang },
    children,
  );
}

export function setUiLanguage(lang: UiLang) {
  if (lang !== 'en' && lang !== 'es') return;
  if (currentLang === lang) return;
  currentLang = lang;                 // immediate for non-React callers
  if (providerSet) providerSet(lang); // Context update → tree re-render
}

export function getUiLanguage(): UiLang {
  return currentLang;
}

export function t(key: Key, lang?: UiLang): string {
  const entry = STRINGS[key];
  if (!entry) return key as string;
  return entry[lang ?? currentLang] ?? entry.en ?? (key as string);
}

// Hook variant. Returns the active language AND re-renders the
// component whenever the language flips, because Context updates
// trigger re-renders of every subscriber.
export function useUiLanguage(): UiLang {
  return React.useContext(LanguageContext);
}
