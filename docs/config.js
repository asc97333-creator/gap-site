// 브라우저 호출을 막는 거래소(MEXC, BingX, KuCoin, HTX, Aevo, Extended, Backpack, edgeX, 업비트, 코인원, 코빗, 고팍스)를
// 대신 불러 줄 중계 서버 주소입니다. proxy/worker.js를 Cloudflare Worker로 올린 뒤, 그 주소를 따옴표 안에 넣으세요.
// 예: window.GAP_PROXY = "https://gap-proxy.내계정.workers.dev";
// 비워 두면 거래소를 바로 부르고, 막히는 곳은 수집 상태 탭에 실패로 나옵니다.
window.GAP_PROXY = "https://gap-proxy.asc97333.workers.dev";
