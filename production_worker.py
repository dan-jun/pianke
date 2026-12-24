"""Persistent JSON-lines bridge to the local Video Forge ProductionService."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import sys
import tempfile

BUNDLED_SOURCE = Path(__file__).resolve().parent / 'vendor' / 'video-knowledge-studio'
SOURCE = Path(os.environ.get('PIANKE_FORGE_ROOT', str(BUNDLED_SOURCE)))


def prepare_runtime(production, source):
    name = 'runtime-v2'
    if source != BUNDLED_SOURCE:
        digest = hashlib.sha256(os.fsencode(source)).hexdigest()[:16]
        name += '-' + digest
    runtime = production / name
    if runtime.is_dir():
        return runtime
    production.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix='.' + name + '-', dir=production) as tmp:
        snapshot = Path(tmp) / name
        for folder in ('tools', 'specs'):
            src = source / 'production' / folder
            if not src.is_dir():
                fail(f'工坊文件缺失: {src}')
            shutil.copytree(src, snapshot / 'production' / folder,
                            ignore=shutil.ignore_patterns('__pycache__', '*.pyc'))
        try:
            snapshot.rename(runtime)
        except OSError:
            if not runtime.is_dir():
                raise
    return runtime

def fail(message):
    raise ValueError(message)

def main():
    data = Path(sys.argv[1]).resolve(strict=True)
    if not data.is_dir():
        fail('数据目录必须是现有目录')
    source = SOURCE.resolve(strict=True)
    # Reject redirects before creating any files under the caller's directory.
    production = data / 'production'
    if production.is_symlink():
        fail('数据目录中的 production 不能是符号链接')
    if production.exists():
        for item in production.rglob('*'):
            if item.is_symlink():
                fail('制作目录不能包含符号链接')
    runtime = prepare_runtime(production, source)
    sys.path.insert(0, str(source))
    from vks.production import ProductionService
    service = ProductionService(runtime, data)
    def safe_project(pid):
        if not isinstance(pid, str):
            fail('项目编号无效')
        project = service._project(pid)
        for item in project.rglob('*'):
            if item.is_symlink():
                fail('项目中不能包含符号链接')
        return project
    for line in sys.stdin:
        request_id = None
        try:
            req = json.loads(line)
            request_id = req.get('id')
            op = req.get('op')
            if op == 'modes':
                value = service.modes_payload()
            elif op == 'create':
                title, mode, segments = req.get('title'), req.get('mode'), req.get('segments')
                if not isinstance(title, str) or not title.strip() or not isinstance(mode, str):
                    fail('标题和模式不能为空')
                if not isinstance(segments, list) or not segments or len(segments) > 240:
                    fail('需要 1 至 240 条课程字幕')
                pages = []
                for i, segment in enumerate(segments):
                    if not isinstance(segment, dict) or not isinstance(segment.get('text'), str) or not segment['text'].strip() or not isinstance(segment.get('id'), str) or not segment['id']:
                        fail('字幕必须包含编号和文字')
                    citations = segment.get('citations', [segment['id']])
                    if not isinstance(citations, list) or not citations or any(not isinstance(c, str) or not c for c in citations):
                        fail('字幕引用无效')
                    pages.append({'id': f'c{i+1:03}', 'type': 'bullets', 'title': f'片段 {i+1}', 'narration': segment['text'].strip(), 'items': [segment['text'].strip()], 'citations': citations})
                spec = {'title': title, 'pages': pages, 'transcript': '\n'.join(s['text'].strip() for s in segments)}
                value = service.create(mode, title, json.dumps(spec, ensure_ascii=False))
            elif op == 'list':
                value = service.list_projects()
            elif op == 'read':
                safe_project(req.get('projectId'))
                value = service.project(req['projectId'])
            elif op == 'clone':
                safe_project(req.get('projectId'))
                source_project = service.project(req['projectId'])
                value = service.create(source_project['mode'], source_project['title'], json.dumps(source_project['spec'], ensure_ascii=False))
            elif op == 'save':
                safe_project(req.get('projectId'))
                spec = req.get('spec')
                if not isinstance(spec, dict) or not isinstance(spec.get('pages'), list) or not 1 <= len(spec['pages']) <= 240 or any(not isinstance(p, dict) for p in spec['pages']):
                    fail('草稿必须包含 1 至 240 页')
                value = service.save_spec(req['projectId'], spec)
            elif op == 'start':
                project = safe_project(req.get('projectId'))
                action = req.get('action')
                if action not in ('generate', 'gates', 'render', 'qa', 'verify', 'status'):
                    fail('不支持的制作操作')
                scene = 'gen_' + req['projectId'] + '.py'
                if action == 'generate' and (
                    (project / 'storyboard.json').exists()
                    or any((root / 'production' / 'scenes' / scene).exists()
                           for root in (runtime, production / 'runtime'))
                ):
                    fail('已有生成结果；请创建新项目以避免覆盖')
                if action == 'render' and 'voice' in req:
                    voice = req['voice']
                    if voice != 'windows':
                        fail('不支持的制作配音选项')
                    if not getattr(service, 'supports_windows_voice', False):
                        fail('当前工坊版本不支持 Windows 离线中文配音')
                    value = service.start_job(req['projectId'], action, voice=voice)
                else:
                    value = service.start_job(req['projectId'], action)
            elif op == 'job':
                value = service.job(req.get('jobId'))
                if value is None:
                    fail('找不到制作任务；任务仅在当前工作进程中可查询')
            elif op == 'cancel':
                value = service.cancel(req.get('jobId'))
            else:
                fail('不支持的请求')
            print(json.dumps({'id': request_id, 'result': value}, ensure_ascii=False), flush=True)
        except Exception as exc:
            print(json.dumps({'id': request_id, 'error': str(exc)}, ensure_ascii=False), flush=True)
    shutdown = getattr(service, 'shutdown', None)
    if shutdown:
        shutdown()
    else:
        for job_id in list(service.processes):
            service.cancel(job_id)

if __name__ == '__main__':
    try:
        main()
    except Exception as exc:
        print(str(exc), file=sys.stderr, flush=True)
        sys.exit(1)
