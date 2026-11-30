/** What Capri says on the desktop when she comes over from the phone or goes back to it */
export type PhoneLine = 'arrive' | 'leave' | 'presArrive' | 'presLeave' | 'noPhone' | 'phoneGone'

const LINES: Record<string, Record<PhoneLine, string>> = {
  en: {
    arrive: 'Made it over from your phone! On it.',
    leave: 'Done. Heading back to your phone.',
    presArrive: 'Here I am! Came over from your phone.',
    presLeave: 'Off to your phone. See you there!',
    noPhone: "I can't see your phone. Open Capri on it first.",
    phoneGone: 'Your phone disconnected, so I came back.'
  },
  es: {
    arrive: '¡Llegué desde tu celu! Ya lo hago.',
    leave: 'Listo. Vuelvo a tu celu.',
    presArrive: '¡Acá estoy! Me pasé desde tu celu.',
    presLeave: 'Me voy a tu celu. ¡Nos vemos allá!',
    noPhone: 'No veo tu celu conectado. Abrí Capri en el celular primero.',
    phoneGone: 'Tu celu se desconectó, así que volví.'
  },
  pt: {
    arrive: 'Cheguei do seu celular! Já faço.',
    leave: 'Pronto. Voltando pro seu celular.',
    presArrive: 'Aqui estou! Vim do seu celular.',
    presLeave: 'Indo pro seu celular. Te vejo lá!',
    noPhone: 'Não vejo seu celular conectado. Abra o Capri nele primeiro.',
    phoneGone: 'Seu celular desconectou, então voltei.'
  },
  fr: {
    arrive: "J'arrive de ton téléphone ! Je m'en occupe.",
    leave: "C'est fait. Je retourne sur ton téléphone.",
    presArrive: 'Me voilà ! Je viens de ton téléphone.',
    presLeave: 'Je file sur ton téléphone. On se voit là-bas !',
    noPhone: "Je ne vois pas ton téléphone. Ouvre d'abord Capri dessus.",
    phoneGone: "Ton téléphone s'est déconnecté, alors je suis revenue."
  },
  de: {
    arrive: 'Bin vom Handy rübergekommen! Ich mach das.',
    leave: 'Erledigt. Ich geh zurück aufs Handy.',
    presArrive: 'Da bin ich! Vom Handy rübergekommen.',
    presLeave: 'Ab aufs Handy. Wir sehen uns dort!',
    noPhone: 'Ich sehe dein Handy nicht. Öffne zuerst Capri darauf.',
    phoneGone: 'Dein Handy hat die Verbindung verloren, also bin ich zurück.'
  },
  it: {
    arrive: 'Arrivata dal tuo telefono! Ci penso io.',
    leave: 'Fatto. Torno sul tuo telefono.',
    presArrive: 'Eccomi! Sono passata dal tuo telefono.',
    presLeave: 'Vado sul tuo telefono. Ci vediamo lì!',
    noPhone: 'Non vedo il tuo telefono. Apri prima Capri lì.',
    phoneGone: 'Il tuo telefono si è disconnesso, quindi sono tornata.'
  },
  ja: {
    arrive: 'スマホから来たよ！すぐやるね。',
    leave: '終わったよ。スマホに戻るね。',
    presArrive: 'ここだよ！スマホから来たよ。',
    presLeave: 'スマホに行くね。向こうで会おう！',
    noPhone: 'スマホが見つからないよ。先にスマホでCapriを開いてね。',
    phoneGone: 'スマホの接続が切れたから、戻ってきたよ。'
  },
  ko: {
    arrive: '휴대폰에서 왔어! 바로 할게.',
    leave: '끝났어. 휴대폰으로 돌아갈게.',
    presArrive: '나 여기 있어! 휴대폰에서 왔어.',
    presLeave: '휴대폰으로 갈게. 거기서 봐!',
    noPhone: '휴대폰이 안 보여. 먼저 휴대폰에서 Capri를 열어 줘.',
    phoneGone: '휴대폰 연결이 끊겨서 돌아왔어.'
  },
  ru: {
    arrive: 'Я с твоего телефона! Сейчас сделаю.',
    leave: 'Готово. Возвращаюсь в телефон.',
    presArrive: 'Я здесь! Пришла с твоего телефона.',
    presLeave: 'Ухожу в твой телефон. Увидимся там!',
    noPhone: 'Не вижу твой телефон. Сначала открой на нём Capri.',
    phoneGone: 'Телефон отключился, так что я вернулась.'
  },
  zh: {
    arrive: '我从你的手机过来了！马上去做。',
    leave: '好了。我回你的手机啦。',
    presArrive: '我在这儿！从你的手机过来的。',
    presLeave: '我去你的手机了，那边见！',
    noPhone: '我看不到你的手机。先在手机上打开 Capri 吧。',
    phoneGone: '你的手机断开了，所以我回来了。'
  }
}

export function phoneLine(key: PhoneLine, lang: string | undefined): string {
  const code = String(lang || 'en').toLowerCase().slice(0, 2)
  return (LINES[code] || LINES.en)[key]
}
