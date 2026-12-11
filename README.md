# Dotravel 항공권 검색

10년 이상 항공 발권 전문 Dotravel의 항공권 검색 사이트. 실시간 운임 공급사는 **Ignav**로 확정.

정적 사이트(`index.html`) + 운임 서버(`worker/`, Cloudflare Worker) 구조.

- 서버를 연결하지 않으면 사이트는 **예시 데이터**로 동작하고, 화면에 그렇다고 표시됩니다.
- 실시간 운임은 Ignav API(항공사·여행사 운임과 예약 링크)를 씁니다. API 키는 Worker에만 두고 브라우저에는 노출하지 않습니다.

## 1. 운임 서버 배포 (10분)

```bash
cd worker
npm i -g wrangler          # 또는 npx wrangler
wrangler login
wrangler secret put IGNAV_API_KEY   # ignav.com 대시보드에서 받은 키
# wrangler.toml 의 ALLOWED_ORIGINS 를 사이트 주소로 수정
wrangler deploy
```

배포 후 나온 주소(예: `https://flight-fares.<계정>.workers.dev`)를 복사합니다.

## 2. 사이트 설정

`index.html` 맨 아래 스크립트의 `CONFIG`를 채웁니다.

| 항목 | 내용 |
|---|---|
| `apiBase` | 1에서 받은 Worker 주소 |
| `kakaoUrl` | 카카오톡 채널 채팅 링크 |
| `phone` | 대표 전화 |
| `biz` | 대표자, 사업자등록번호, 관광사업(여행업) 등록번호, 통신판매업 신고번호 |

`biz`의 빈 값은 화면에 나오지 않습니다. 여행업·통신판매 사업자는 사이트에 사업자 정보를 표시해야 하므로 공개 전에 채워야 합니다.

## 3. 사이트 공개

GitHub Pages, Cloudflare Pages 어디든 `index.html` 하나만 올리면 됩니다.

## 비용과 한도

| 항목 | 내용 |
|---|---|
| Ignav | 처음 1,000건 무료(1회성), 이후 1,000건당 2달러부터. 검색 1회 = 1건, 예약처 보기 1회 = 1건 |
| 캐시 | 같은 조건 검색은 30분간 서버 캐시를 써서 과금되지 않음 |
| 남용 방지 | IP당 10분에 검색 20회(`SEARCH_LIMIT`), 허용 사이트(`ALLOWED_ORIGINS`) 외 요청 차단 |
| Cloudflare Worker | 무료 플랜 하루 10만 요청 |

트래픽이 늘면 Cloudflare Turnstile(봇 차단)이나 Rate Limiting 규칙을 추가하세요.
