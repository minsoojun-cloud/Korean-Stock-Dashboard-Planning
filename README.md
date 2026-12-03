# 한국 주식관리 대시보드 (Korean Stock Dashboard)

가치·원칙 기반 한국 주식 포트폴리오 관리, 매매 타이밍 판정, 차트 매물대 분석, 관심종목 AI 애널리스트 리포트, 종목 AI 질의응답, 매매일지를 제공하는 앱입니다.

## 구성
- **`android/`** — 서버 없이 기기에서 단독 실행되는 Android 앱 (WebView + JavaScript 백엔드 + AndroidBridge + Gemini API Key + Google Play 자동 업데이트)
  - 빌드: `android/build_apk.sh` (서명 키 `android/keystore/`는 저장소에 포함되지 않음)
  - 스토어 등록 자료: `android/store_listing/`
- **`web/`** — 이전 웹 버전 소스 (FastAPI + Firestore + Vertex AI). 클라우드 배포는 종료되었으며 참고용으로 보관합니다.

## 개인정보처리방침
- [개인정보처리방침 (Privacy Policy)](docs/privacy-policy.md)
