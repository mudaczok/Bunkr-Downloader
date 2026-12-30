# Bunkr-Downloader
# Bunkr Downloader

Автономная версия юзерскрипта **Bunkr Album Downloader**.

## Установка

1. Установите расширение [Tampermonkey](https://www.tampermonkey.net/) (или другой менеджер юзерскриптов).
2. Нажмите на прямую ссылку для установки:
   **[Установить bunkr-album-downloader.user.js]([[[https://raw.githubusercontent.com/<ваш-ник>/<имя-репозитория>/main/bunkr-album-downloader.user.js](https://github.com/mudaczok/Bunkr-Downloader/raw/refs/heads/main/bunkr-downloader.user.js)]**
3. Подтвердите установку во всплывающем окне Tampermonkey.

## Использование

1. Откройте любой альбом на поддерживаемом домене Bunkr.
2. В правом нижнем углу появится панель **Bunkr Album Downloader**.
3. Нажмите **▶ Download All**:
   * В браузерах с поддержкой выбора папок (Chrome, Edge и др.) скрипт предложит выбрать папку и будет писать файлы напрямую с проверкой размера и докачкой.
   * В остальных браузерах (или если включена галочка **tab mode**) загрузка пойдёт через фоновую вкладку `dl.bunkr.cr`.
