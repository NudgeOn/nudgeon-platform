# NudgeOn

<p align="center">
  <a href="https://github.com/NudgeOn/nudgeon-platform/actions/workflows/ci.yml"><img src="https://github.com/NudgeOn/nudgeon-platform/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-Apache%202.0-blue.svg" alt="License: Apache-2.0" /></a>
  <img src="https://img.shields.io/badge/status-partner--beta%20candidate-blue.svg" alt="status: partner-beta candidate" />
</p>

<p align="center">
  <img src="docs-public/assets/nudgeon-logo.png" alt="NudgeOn" width="440" />
</p>

<p align="center">
  <a href="README.md">English</a> · <b>한국어</b>
</p>

**NudgeOn은 제품팀을 위한 오픈소스 고객 인게이지먼트 플랫폼입니다.**

앱 이벤트를 수집하고, 대상을 정의하고, 저니를 실행해 모바일 푸시를 발송합니다. 데이터와 발송 인프라는 직접 관리할 수 있으며 플랫폼 소스는 Apache-2.0으로 제공됩니다.

**Safe Boot Preview로 로컬에서 시작하세요.**
`./nudgeon up`으로 서비스를 시작한 뒤 설치 화면에 설치 코드를 입력해 첫 Owner 계정을 만드세요. 현재는 파트너 베타 후보입니다. 검증 결과와 남은 작업은 [출시 체크리스트](docs-public/RELEASE-CHECKLIST.md)에서 확인할 수 있습니다.

## 현재 범위

- 이벤트 수집과 고객·디바이스 기록
- 속성과 이벤트 기반 대상 조건
- 대기·메시지 노드를 포함한 이벤트 기반 저니
- FCM과 APNs 모바일 푸시 발송 경로
- Safe Boot Preview를 통한 로컬 셀프호스팅

## 전체 아키텍처

고객 앱의 이벤트를 수집하고, 고객 조건과 저니에 따라 푸시를 발송합니다. 아래 그림은 **현재 코드의 구성과 연결**을 기준으로 하며, 운영 완료를 의미하지 않습니다.

![NudgeOn 전체 아키텍처 — SDK, API, 큐, 워커, 저장소, Push 채널](docs-public/assets/architecture.svg)

<details>
<summary>상세 아키텍처와 데이터 흐름 (Mermaid)</summary>

```mermaid
flowchart TB
  subgraph clients["고객 앱 · 고객사 서버"]
    direction LR
    bridges["React Native · Flutter<br/>무상태 브리지"]
    native["iOS · Android 코어 SDK<br/>식별 · 이벤트 · 오프라인 큐 · 푸시"]
    backend["고객사 백엔드<br/>Server Key"]
    bridges --> native
  end

  subgraph control["관리 · 수집 API"]
    direction LR
    console["관리 콘솔 · Next.js<br/>온보딩 · 고객 · 세그먼트 · 저니 · 리포트"]
    management["관리 API · NestJS<br/>세션 인증 · 테넌트별 리소스 접근"]
    segmentApi["세그먼트 DSL → SQL<br/>속성·이벤트 조건 · 대상 스냅샷<br/>동일 기기의 앱·OS 버전 조건"]
    ingestion["Ingestion API · NestJS<br/>API Key · 입력 검증 · Rate Limit"]
    console <-->|"공유 API 클라이언트"| management
    management --> segmentApi
  end

  subgraph queues["Redis · libqueue 경유 Redis Streams"]
    direction LR
    ingestQ["stream:ingest"]
    eventsQ["stream:events"]
    entryQ["stream:journey.entry"]
    sendQ["stream:send.push"]
    redisState["중복 억제 · 빈도 제한 · 캐시"]
  end

  subgraph engine["실행 엔진 · Go 워커"]
    direction LR
    ingestWorker["Ingest Consumer<br/>고객·디바이스 갱신 · 병합 · 이벤트 적재"]
    trigger["Trigger Matcher<br/>이벤트 → 저니 진입·이탈"]
    scheduler["Scheduler<br/>대기·메시지 노드 · 정책 · 디바이스별 발송"]
    relay["Outbox Relay<br/>커밋된 발송 작업을 큐로 전달"]
    channel["Channel Worker<br/>크리덴셜 검증·복호화 · PushPlugin<br/>재시도·DLQ·선점 복구 미완성"]
  end

  subgraph storage["데이터 저장"]
    direction LR
    pg[("PostgreSQL<br/>테넌트 · 멤버 · 키 · 암호화 크리덴셜<br/>고객 · 디바이스 · 저니 상태 · Outbox")]
    ch[("ClickHouse<br/>수집 원본 · 이벤트 · 프로필 미러<br/>대상 스냅샷 · 발송 로그 · 사용량")]
  end

  subgraph delivery["외부 Push 채널"]
    direction LR
    providers["FCM · APNs"]
    device["고객 디바이스<br/>알림 수신 · 열기"]
  end

  native -->|"SDK Key · HTTPS"| ingestion
  backend -->|"Server Key · HTTPS"| ingestion
  ingestion --> ingestQ
  ingestion -->|"원본 비동기 적재"| ch
  ingestion -->|"Rate Limit"| redisState
  management <--> pg
  management -->|"로그 · 리포트 조회"| ch
  segmentApi <--> ch
  segmentApi -->|"단발 캠페인 대상 참조"| entryQ
  ingestQ --> ingestWorker
  ingestWorker --> pg
  ingestWorker -->|"이벤트 · 프로필 미러"| ch
  ingestWorker -->|"정규화 이벤트 · 실패 복구 미완성"| eventsQ
  eventsQ --> trigger
  trigger <--> pg
  trigger --> entryQ
  entryQ --> scheduler
  ch -->|"대상 스냅샷 읽기"| scheduler
  scheduler <--> pg
  scheduler -->|"빈도 제한"| redisState
  scheduler -->|"발송 생략 사유"| ch
  pg -->|"Outbox"| relay
  relay --> sendQ
  sendQ --> channel
  channel <--> pg
  channel -->|"중복 억제"| redisState
  channel -->|"발송 결과"| ch
  channel --> providers
  providers --> device
  device -->|"수신·오픈 콜백"| native
  native -.->|"도달·오픈 이벤트: 발송 ID 연결 미완성"| ingestion
  native -.->|"수신 동의 · 로그아웃 · 토큰 소유권 동기화 미완성"| ingestion

  segmentWorker["세그먼트 워커 · 활성 세그먼트를 60초마다 평가"]
  future["v1.5 이후 계획<br/>알림톡 · SMS · 이메일 · 분기 저니"]
  segmentWorker --> ch
  channel -.-> future

  classDef active fill:#eaf6fb,stroke:#1685ad,color:#102b46
  classDef data fill:#f2f5f9,stroke:#708499,color:#102b46
  classDef planned fill:#fff8e7,stroke:#b38b35,color:#684f12,stroke-dasharray:5 5
  class ingestion,management,segmentApi,ingestWorker,trigger,scheduler,relay,channel,segmentWorker active
  class pg,ch,redisState data
  class future planned
```

</details>

- **실선**: 코드에 연결이 존재합니다. 실기기·장애 복구·부하 검증 통과를 뜻하지는 않습니다.
- **점선**: 아직 완성되지 않은 연결 또는 향후 구현 범위입니다. 현재 실제 채널 구현은 FCM/APNs Push와 이메일(SMTP · AWS SES · Resend(SMTP/API + 웹훅) · NHN Cloud)입니다.
- **배포**: Docker Compose로 API·콘솔·워커와 PostgreSQL·ClickHouse·Redis를 구성합니다. 외부 DB 연결 설정과 Prometheus 지표도 포함하며, 관리형 DB 호환성과 백업 복구는 별도 검증이 필요합니다.
- **SDK**: 네이티브 코어가 상태를 관리하고 RN/Flutter는 이를 호출합니다. SDK 배포와 4개 플랫폼의 전체 연동 검증은 진행 중입니다.

### 런타임 한 장 요약

위 그림이 전체 연결이라면, 아래는 **푸시 한 건이 지나는 주경로와 신뢰 경계**만 남긴 요약본입니다. 나머지 스트림·규칙은 그림 안 카드에 적혀 있습니다.

![NudgeOn 런타임 아키텍처 — 푸시 주경로와 신뢰 경계](docs-public/architecture/runtime-architecture.svg)

- **주경로**: SDK → Ingestion API → `stream:ingest` → Ingest Consumer → `stream:events` → Trigger Matcher → `stream:journey.entry` → Journey Scheduler → `stream:send.push` → Channel Worker → FCM · APNs
- **신뢰 경계**: 외부(고객 앱·고객사 서버) / 인증 에지(`pk_` SDK Key · `sk_` Server Key · 세션 쿠키) / 내부 평면(비공개 네트워크, 요청 단위 인증 없음) / 외부 채널 벤더 egress
- **인터랙티브 버전**: [`docs-public/architecture/runtime-architecture.html`](docs-public/architecture/runtime-architecture.html) — 브라우저로 파일을 열면 검색·경로 추적·다크 모드·PNG/SVG 내보내기를 쓸 수 있습니다. 도형 정의 원본은 같은 폴더의 `runtime-architecture.json`입니다.


## 현재 상태와 남은 작업

현재는 **파트너 베타 후보**입니다. 실기기 푸시가 수신 → 열기 → 리포트 대사까지 왕복했고, 발송·저니·설치·격리·백업 게이트는 자동화된 시험으로 닫았습니다. 베타 전에 남은 것은 사람·자격증명·실환경이 필요한 항목이며 [출시 체크리스트](docs-public/RELEASE-CHECKLIST.md)에 정리했습니다. 공개 문서 전체 목록은 [`docs-public/README.md`](docs-public/README.md)에 있습니다.

API 연동 방법과 전체 엔드포인트는 [API 가이드](docs-public/API.md)에서 확인할 수 있습니다.

콘솔 화면은 [콘솔 안내](docs-public/CONSOLE-GUIDE.md)에 실제 캡처와 함께 정리했습니다. 이메일은 SMTP·AWS SES·NHN Cloud·Resend를 지원하며, Resend는 웹훅으로 도달·오픈·클릭까지 수집합니다 ([Resend 설정 가이드](docs-public/RESEND-SETUP.md)).

## 구조

```
apps/
  api/        NestJS — 관리 API + Ingestion API
  console/    Next.js — 어드민 콘솔
  worker/     Go — 실행 엔진 (--role: ingest-consumer|scheduler|trigger-matcher|segment|channel)
packages/
  openapi/         OpenAPI 3.1 스펙 + 공유 클라이언트 (자동 생성은 예정)
  queue-schemas/   큐 메시지 JSON Schema (단일 출처)
  libqueue-ts/     Redis Streams 래퍼 (TS, 생산)
  libqueue-go/     Redis Streams 래퍼 (Go, 생산·소비)
  segment-dsl/     세그먼트 DSL 스키마 + 골든 테스트
db/
  postgres/        schema.sql + 순번 upgrades (cmd/migrate가 적용)
  clickhouse/      순번 SQL 마이그레이션
deploy/            Docker Compose
```

SDK는 형제 저장소에 있습니다: [iOS](https://github.com/NudgeOn/nudgeon-ios-sdk) · [Android](https://github.com/NudgeOn/nudgeon-android-sdk) · [React Native](https://github.com/NudgeOn/nudgeon-rn-sdk) · [Flutter](https://github.com/NudgeOn/nudgeon-flutter-sdk)

## 빠른 시작 (개발)

```bash
# 저장소 루트에서 실행. 기존 .env는 보존한다.
test -f .env || cp .env.example .env
set -a
. ./.env
set +a
# 데이터 서비스만 (앱은 로컬 실행)
docker compose -f deploy/compose.yaml --profile full up -d --wait
go run ./apps/worker/cmd/migrate db        # 스키마 적용 (멱등)
pnpm install && pnpm build
```

다음 명령은 각각 별도 터미널에서 실행합니다. 각 터미널에서도 저장소 루트에서 `set -a; . ./.env; set +a`로 환경변수를 먼저 로드하세요. API와 worker는 같은 마스터키를 사용해야 합니다. `.env.example`의 키는 로컬 개발용이며, 실제 설치에는 `./nudgeon up`을 사용하세요.

```bash
pnpm --filter @nudgeon/api dev                # 관리·Ingestion API :8080
go run ./apps/worker/cmd/worker --role=all # 워커 (전 역할)
pnpm --filter @nudgeon/console dev            # 콘솔 :3000
```

## 셀프호스팅 — Safe Boot Preview

```bash
# Docker Engine/Compose v2를 시작한 뒤 저장소 루트에서 실행합니다.
./nudgeon up

# 컨테이너와 redacted 설치 상태를 다시 확인합니다.
./nudgeon status
```

Safe Boot는 별도 `.env` 작성 없이 로컬 시크릿을 생성하고, 개발 seed를 넣지 않은 스택을 기동하며, 브라우저의 `http://localhost:8080/setup`에서 PostgreSQL·Redis·ClickHouse·API·worker·console 준비 상태를 보여줍니다. DB와 내부 서비스는 호스트에 직접 공개하지 않고 gateway 하나만 `127.0.0.1`에 바인딩합니다. 8080 포트를 이미 사용 중이면 `NUDGEON_PORT=18080 ./nudgeon up`처럼 바꿀 수 있습니다.

Safe Boot는 저장소 소스로 이미지를 로컬에서 빌드합니다. 설치 코드는 첫 Owner를 만들 때 사용합니다. Test Inbox와 버전별 배포 이미지는 [출시 체크리스트](docs-public/RELEASE-CHECKLIST.md)에서 진행 상황을 확인하세요.

명령·수동 개발 Compose·관리형 DB·백업·업그레이드는 [배포 가이드](docs-public/DEPLOY.md), 전체 위자드 목표와 구현 경계는 [P0 Docker Setup Wizard PRD](docs-public/DOCKER-SETUP-WIZARD-PRD.md), 출시 증거는 [출시 체크리스트](docs-public/RELEASE-CHECKLIST.md)에서 확인할 수 있습니다.

## 운영 도구

```bash
go run ./apps/worker/cmd/seed --tenant <uuid> --app <uuid> --users 500000   # 합성 데이터
go run ./apps/worker/cmd/loadgen --key pk_... --rate 5000 --dur 30s          # 수집 부하
node tests/isolation/run.mjs                                                  # 테넌트 격리 검증
```

## 라이선스

별도 표시가 없는 NudgeOn 플랫폼의 소스 코드와 문서는 [Apache License 2.0](LICENSE)으로 제공됩니다. NudgeOn 이름·워드마크·로고와 `docs-public/assets/nudgeon-logo.png`는 Apache-2.0 허여 대상이 아닙니다.

범위와 재배포 안내는 [라이선싱 가이드](docs-public/LICENSING.md), 브랜드 사용 조건은 [상표 정책](TRADEMARKS.md), 제3자 구성요소 경계는 [제3자 고지](THIRD_PARTY_NOTICES.md)를 확인하세요.

공개 소스 배포본은 `v0.1.0-preview.1` 태그로 고정할 수 있습니다. 해당 버전에서 `NUDGEON_VERSION=0.1.0-preview.1 NUDGEON_RELEASE_IMAGE_VERSION='' ./nudgeon up`을 실행하면 Safe Boot가 서비스를 로컬에서 빌드합니다.

고정 버전 설치 방법과 릴리스별 변경 사항은 [변경 기록](CHANGELOG.md)에서 확인하세요.
