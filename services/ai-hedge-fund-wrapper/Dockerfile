# Build context is ./services/ai-hedge-fund (the upstream submodule).
# This Dockerfile mirrors upstream's docker/Dockerfile then applies our patch.
FROM python:3.11-slim

WORKDIR /app
ENV PYTHONPATH=/app

RUN pip install --no-cache-dir poetry==1.7.1

# Cache deps independently of source changes
COPY pyproject.toml poetry.lock* /app/
RUN poetry config virtualenvs.create false \
    && poetry install --no-interaction --no-ansi --no-root

# Source
COPY . /app/

# Patch: route financialdatasets.ai calls to in-network adapter
RUN sed -i 's|https://api.financialdatasets.ai|http://hf-data-adapter:8000|g' /app/src/tools/api.py \
    && grep -q 'http://hf-data-adapter:8000' /app/src/tools/api.py \
    && echo "Patched: api.py routed to hf-data-adapter"

CMD ["python", "src/main.py"]
