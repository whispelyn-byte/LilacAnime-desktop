## 재생과 자막

- Miruro 영상이 시작되지 않으면 같은 음성 언어의 다른 서버로 재시도합니다. Miruro와 RE:Anime에서 서버 응답이 늦어지면 무한 대기 대신 안내를 표시합니다. (#37, #38, #40)
- 회차를 빠르게 바꿀 때 이전 영상의 요청 정보가 새 재생에 섞이는 문제를 고쳤습니다. 다른 영상 서버로 쿠키와 인증 정보가 전달되지 않도록 요청 범위도 제한했습니다.
- Windows에서 설치 경로가 길어 자막 싱크 도구 설치에 실패하던 문제를 고쳤습니다.

## 목록과 검색

- 이어서 보기에서 제목이 긴 작품도 같은 너비로 표시합니다. (#36)
- 특별편과 극장판에 TV 본편의 한국어 제목이 붙는 경우를 줄였습니다. (#40)
- AnimeNoSub와 링크애니의 필터 검색을 복구했습니다. Linkkf 서버 주소를 찾을 수 없을 때는 필터에 대체 출처를 표시하고 링크애니 결과를 보여 줍니다.

## Linux AppImage

- x86_64용 AppImage를 추가했습니다. 다운로드한 파일에 실행 권한을 부여한 뒤 실행하세요. 앱에서 업데이트할 때는 GitHub 릴리스의 SHA-256과 대조한 뒤 기존 파일을 교체합니다. (#41)

## 다운로드

- Windows: `LilacAnime-Setup.exe`
- Mac Apple Silicon: `LilacAnime-mac-arm64.dmg`
- Mac Intel: `LilacAnime-mac-x64.dmg`
- Linux x64 AppImage: `LilacAnime-linux-x86_64.AppImage`
- Linux x64 Debian: `LilacAnime-linux-amd64.deb`
- Linux arm64 Debian: `LilacAnime-linux-arm64.deb`
