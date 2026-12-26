/** Notes the whole text of the page each time it changes, from now on. */
export function textsThatAppear() {
  const texts: string[] = []
  const observer = new MutationObserver(() => texts.push(document.body.textContent))
  observer.observe(document.body, { childList: true, subtree: true, characterData: true })
  return () => {
    observer.disconnect()
    return texts
  }
}
