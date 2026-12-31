const EDGE = 8;

export function hudBounds(screen: HTMLElement) {
  const insets = getComputedStyle(screen);
  return {
    left: EDGE + parseFloat(insets.paddingLeft),
    top: EDGE + parseFloat(insets.paddingTop),
    right: window.innerWidth - EDGE - parseFloat(insets.paddingRight),
    bottom: window.innerHeight - EDGE - parseFloat(insets.paddingBottom),
  };
}
