/* Transfer one verified file without replacement or a second writable name.
 * Never emulate an unsupported exclusive move with stat + rename or link. */
#if defined(_WIN32)
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
static WCHAR source[32768], destination[32768];

void WINAPI mainCRTStartup(void)
{
    DWORD n = GetEnvironmentVariableW(L"VOXA_MOVE_FROM", source, 32768);
    DWORD m = GetEnvironmentVariableW(L"VOXA_MOVE_TO", destination, 32768);
    if (!n || !m || n >= 32768 || m >= 32768) ExitProcess(1);
    /* No REPLACE_EXISTING and no COPY_ALLOWED across volumes. */
    if (MoveFileExW(source, destination, 0)) ExitProcess(0);
    DWORD error = GetLastError();
    if (error == ERROR_ALREADY_EXISTS || error == ERROR_FILE_EXISTS) ExitProcess(17);
    ExitProcess(error == ERROR_FILE_NOT_FOUND ? 2 : 1);
}
#else
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#ifdef __linux__
#include <sys/syscall.h>
#include <unistd.h>
#include <linux/fs.h>
#endif

int main(void)
{
    const char *from = getenv("VOXA_MOVE_FROM"), *to = getenv("VOXA_MOVE_TO");
    if (!from || !to || *from != '/' || *to != '/') return 1;
#ifdef __APPLE__
    if (!renamex_np(from, to, RENAME_EXCL)) return 0;
#elif defined(__linux__) && defined(SYS_renameat2)
    if (!syscall(SYS_renameat2, AT_FDCWD, from, AT_FDCWD, to, RENAME_NOREPLACE)) return 0;
#else
    return 95;
#endif
    if (errno == EEXIST) return 17;
    if (errno == ENOENT) return 2;
    perror("Exclusive slot move");
    return 1;
}
#endif
