# 자리콕 (JariKok) — 실시간 선착순 자리뽑기

밀리초 단위 서버 판정과 Server-Sent Events(SSE) 실시간 동기화를 제공하는 가볍고 빠른 선착순 자리뽑기 웹 서비스입니다.
외부 npm 의존성이 없는 순수 Node.js 서버로 구성되어 있어 로컬 실행 및 클라우드 배포가 간편합니다.

## 주요 기능

- **원자적 선착순 처리**: 여러 명이 같은 좌석을 동시에 클릭해도 단일 스레드 원자적 판정으로 정확히 1명만 확정되고 나머지는 `409 Conflict` 안내와 함께 즉시 갱신됩니다.
- **서버 기준 시각 카운트다운**: 참여자 기기 시계가 달라도 `/api/time` 왕복 지연(RTT)을 보정해 모든 참여자가 동일한 시각에 오픈을 맞이합니다.
- **자유로운 좌석/통로 배치**: 템플릿(`세미나홀`, `강의실`, `오피스 섬`, `소규모`)과 행·열 조절, 통로/빈 공간 클릭 편집을 지원합니다.
- **실시간 현황판 & 기록**: 남은 좌석 수, 진행률, 실시간 선점 로그(밀리초 포함), 이름·좌석 검색 가능한 명단 제공.
- **영구 클라우드 DB 연동 (선택·무료)**: `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN` 환경변수만 넣으면 무료 **Upstash Redis**(카드 불필요, 월 50만 건 무료, 250MB)에 자동 저장되어 무료 서버가 슬립·재시작되어도 데이터가 유지됩니다. 미설정 시 로컬 `data/rooms.json`으로 자동 동작합니다.
- **관리자 콘솔**: 비밀번호/토큰 인증 후 즉시 오픈, 10초/1분 카운트다운, 일시 잠금, 특정 일시 예약, 익명 모드, 자리 변경 허용 토글, 좌석 편집 모드, 전체 초기화, **CSV 다운로드(UTF-8 BOM, 엑셀 한글 호환)**.
- **샘플 방 기본 제공**:
  - `DEMO01` (2026 신년 워크숍 자리뽑기, 관리자 PIN: `1234`)
  - `CLASS1` (강의실 A-101 좌석 지정, 관리자 PIN: `1234`)

## 로컬 실행

```bash
npm start
# http://localhost:3000
```

동시성·권한·CSV 테스트:

```bash
npm run test:concurrency
```

Upstash Redis 영구 저장·복구 테스트:

```bash
node test-upstash.js
```

## 무료 배포 + 클라우드 DB 연동 방법 (Render + Upstash Redis)

1. **Upstash Redis (무료, 카드 불필요)**
   - https://upstash.com 가입 → **Create Database** (Free, 지역: Tokyo/Singapore 추천)
   - 생성된 DB의 `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN` 복사
2. **Render Free Web Service**
   - [Render 1-Click Blueprint 배포 바로가기](https://render.com/deploy?repo=https://github.com/tjdr1517/jarikok-seat-pick) 클릭
   - 또는 Render 대시보드 → **New → Blueprint** → `tjdr1517/jarikok-seat-pick` 저장소 선택 (`render.yaml` 자동 인식)
   - 환경변수에 `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN` 입력 후 **Apply**
   - 배포 완료 후 `/health` 응답에서 `"storage": "upstash-redis"` 확인!

## 기타 배포 옵션

### Fly.io (도쿄 리전, 영구 볼륨 포함)
```bash
fly launch --copy-config
fly volumes create jarikok_data --region nrt --size 1
fly deploy
```

### Railway
GitHub 저장소를 연결하면 포함된 `railway.json` + `Dockerfile`이 자동 감지되어 빌드 및 배포됩니다.

### Docker 단독 실행
```bash
docker build -t jarikok .
docker run -d -p 3000:3000 -v jarikok_data:/data --name jarikok jarikok
```
