// Whether a question about her taste or opinion points at what's on screen or in the scanner frame.
// "Do you like this?" or "¿qué te parece esto?" wants a look; "what's your opinion about ethical
// hacking?" or "do you like pizza?" is a question for her. Sent to the scanner while she was
// watching the screen, it was never answered.

const POINTS_AT_THE_FRAME =
  /(?:^|[^\p{L}])(?:this|these|here|esto|esta|este|estos|estas|ac[aá]|aqu[ií]|screen|frame|monitor|pantalla|marco|lo\s+que\s+(?:ves|hay|estoy)|what\s+(?:you\s+see|i'?m\s+(?:doing|watching|playing)))(?![\p{L}])/iu

export function isAboutTheFrame(text: string): boolean {
  return POINTS_AT_THE_FRAME.test(text)
}
